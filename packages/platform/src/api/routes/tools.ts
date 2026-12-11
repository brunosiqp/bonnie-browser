import type { BrowserController, PageEntry } from '../../engine/controller.js';
import { ApiError } from '../../errors.js';
import {
  FetchWebpageSchema,
  PagePdfSchema,
  ToolScreenshotSchema,
  ToolSessionQuerySchema,
} from '../../schema/requests.js';
import { htmlToMarkdown } from '../../tools/markdown.js';
import type { ApiKeyRecord } from '../../store/store.js';
import { delay } from '../../util/ids.js';
import { requireScope } from '../auth.js';
import { defineRoute, type ApiContext, type RouteDefinition } from '../route.js';
import { validateUrl } from './control.js';

const TAG = 'Tools';

interface ToolPageOptions {
  /** The calling API key. */
  key: ApiKeyRecord | null;
  sessionId?: string;
  url?: string;
  /** Use a throw-away page that is closed afterwards and never becomes the active page. */
  isolate: boolean;
  newPage?: boolean;
  pageIndex?: number;
  partialOnTimeout?: boolean;
}

/**
 * Runs `work` against a page. Without a session id a short-lived headless
 * session is started for the call and ended afterwards.
 */
async function withToolPage<T>(
  context: ApiContext,
  options: ToolPageOptions,
  work: (controller: BrowserController, page: PageEntry) => Promise<T>,
): Promise<T> {
  const url = options.url ? validateUrl(options.url) : undefined;
  const navigation = { partialOnTimeout: options.partialOnTimeout ?? false };

  if (!options.sessionId) {
    if (!url) throw ApiError.badRequest('url is required when no sessionId is given.');
    const session = await context.engine.create({
      session: { recording: { active: false }, tags: ['bonnie:tool'], timeout: { max_duration: 5, idle_timeout: -1 } },
      browser: { headless: { active: true } },
    });
    try {
      const controller = session.controller;
      if (!controller) throw new ApiError(500, 'The tool session did not start.');
      const page = controller.requireActivePage();
      await controller.navigate(page, url, navigation);
      return await work(controller, page);
    } finally {
      await context.engine.terminate(session.id, 'tool_finished');
    }
  }

  // Acting inside a session someone else started drives that session; it is more than tool use.
  requireScope(options.key, 'sessions:interact');
  const session = context.engine.requireReady(options.sessionId);
  context.engine.touch(session.id);
  const controller = session.controller;

  if (options.pageIndex !== undefined) {
    const page = controller.pages()[options.pageIndex];
    if (!page) throw ApiError.badRequest(`The session has no page at index ${options.pageIndex}.`);
    if (url) await controller.navigate(page, url, navigation);
    return work(controller, page);
  }
  if (url && options.isolate) {
    const page = await controller.createPage('about:blank', { internal: true });
    try {
      await controller.navigate(page, url, navigation);
      return await work(controller, page);
    } finally {
      await controller.closePage(page);
    }
  }
  if (options.newPage) {
    const page = await controller.createPage('about:blank');
    if (url) await controller.navigate(page, url, navigation);
    return work(controller, page);
  }
  const page = controller.requireActivePage();
  if (url) await controller.navigate(page, url, navigation);
  return work(controller, page);
}

const conditionalScopes: RouteDefinition['conditionalScopes'] = [
  { scope: 'sessions:interact', when: '`sessionId` points the tool at an existing session' },
];

export function toolRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/tools/fetch/webpage',
      summary: 'Fetch the rendered content of a page as HTML or Markdown',
      tag: TAG,
      scope: 'tools:use',
      conditionalScopes,
      query: ToolSessionQuerySchema,
      body: FetchWebpageSchema.optional(),
      response: { contentTypes: ['text/html', 'text/markdown', 'text/plain'] },
      handler: async ({ query, body, reply, key }, context) => {
        const input = body ?? {};
        const partial = input.return_partial_on_timeout ?? input.options?.return_partial_on_timeout ?? true;
        const result = await withToolPage(
          context,
          {
            key,
            sessionId: query.sessionId,
            url: input.url,
            isolate: false,
            newPage: input.new_page,
            pageIndex: input.page_index,
            partialOnTimeout: partial,
          },
          async (controller, page) => {
            if (input.wait) await delay(input.wait);
            return controller.evaluate<{ html: string; text: string; type: string; url: string }>(
              page,
              `({
                html: document.documentElement ? document.documentElement.outerHTML : '',
                text: document.body ? document.body.innerText : '',
                type: document.contentType || 'text/html',
                url: location.href,
              })`,
            );
          },
        );
        if (input.format === 'markdown') {
          return reply
            .type('text/markdown; charset=utf-8')
            .send(htmlToMarkdown(result.html, { baseUrl: result.url }));
        }
        // Non-HTML documents (plain text, JSON) are returned as their text, not as the viewer markup.
        if (!/html|xml/i.test(result.type)) {
          return reply.type(`${result.type}; charset=utf-8`).send(result.text);
        }
        return reply.type('text/html; charset=utf-8').send(`<!DOCTYPE html>\n${result.html}`);
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/tools/screenshot',
      summary: 'Take a screenshot of a page',
      tag: TAG,
      scope: 'tools:use',
      conditionalScopes,
      query: ToolSessionQuerySchema,
      body: ToolScreenshotSchema.optional(),
      response: { contentTypes: ['image/png', 'image/jpeg'] },
      handler: async ({ query, body, reply, key }, context) => {
        const input = body ?? {};
        if (input.s3_target_address) {
          throw ApiError.badRequest('s3_target_address is not supported; the image is returned in the response.');
        }
        const jpeg = input.image_quality !== undefined && input.image_quality < 100;
        const image = await withToolPage(
          context,
          { key, sessionId: query.sessionId, url: input.url, isolate: true, partialOnTimeout: true },
          async (controller, page) => {
            const resized = input.width !== undefined || input.height !== undefined;
            if (resized) {
              await controller.send(page, 'Emulation.setDeviceMetricsOverride', {
                width: input.width ?? context.engine.defaults.viewport.width,
                height: input.height ?? context.engine.defaults.viewport.height,
                deviceScaleFactor: 1,
                mobile: false,
              });
            }
            try {
              if (input.wait) await delay(input.wait);
              if (input.scroll_all_content) {
                await controller.evaluate(
                  page,
                  `(async () => {
                    const step = Math.max(200, window.innerHeight);
                    for (let y = 0; y < document.documentElement.scrollHeight && y < 200000; y += step) {
                      window.scrollTo(0, y);
                      await new Promise((resolve) => setTimeout(resolve, 60));
                    }
                    window.scrollTo(0, 0);
                  })()`,
                  { awaitPromise: true, timeoutMs: 60_000 },
                );
              }
              return await controller.captureScreenshot(page, {
                format: jpeg ? 'jpeg' : 'png',
                quality: input.image_quality,
                fullPage: Boolean(input.capture_full_height || input.scroll_all_content),
              });
            } finally {
              if (resized) await controller.send(page, 'Emulation.clearDeviceMetricsOverride').catch(() => undefined);
            }
          },
        );
        return reply.type(jpeg ? 'image/jpeg' : 'image/png').send(image);
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/tools/page-pdf',
      summary: 'Print a page to PDF',
      tag: TAG,
      scope: 'tools:use',
      conditionalScopes,
      query: ToolSessionQuerySchema,
      body: PagePdfSchema.optional(),
      response: { contentTypes: ['application/pdf'] },
      handler: async ({ query, body, reply, key }, context) => {
        const { url, ...print } = body ?? {};
        const pdf = await withToolPage(
          context,
          { key, sessionId: query.sessionId, url, isolate: true, partialOnTimeout: true },
          async (controller, page) => {
            const { data } = await controller.send<{ data: string }>(
              page,
              'Page.printToPDF',
              { ...print, transferMode: 'ReturnAsBase64' },
              120_000,
            );
            return Buffer.from(data, 'base64');
          },
        );
        return reply.type('application/pdf').send(pdf);
      },
    }),
  ];
}
