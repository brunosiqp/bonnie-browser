import type { BrowserController, PageEntry } from '../../engine/controller.js';
import {
  dragAndDrop,
  keyboardShortcut,
  mouseClick,
  mouseDown,
  mouseMove,
  mouseUp,
  scroll,
  typeText,
} from '../../engine/input.js';
import { REST_NAVIGATION_SCHEMES, assertNavigableUrl } from '../../engine/navigation-policy.js';
import { ApiError } from '../../errors.js';
import {
  ClipboardSchema,
  CoordinatesSchema,
  DragDropSchema,
  KeyboardShortcutSchema,
  MouseButtonSchema,
  MouseClickSchema,
  NavigateSchema,
  PasteSchema,
  ScrollSchema,
  TypeTextSchema,
} from '../../schema/requests.js';
import { ClipboardResponseSchema, CopyResponseSchema, StatusResponseSchema } from '../../schema/responses.js';
import { delay } from '../../util/ids.js';
import { defineRoute, type ApiContext, type RouteDefinition } from '../route.js';

const TAG = 'OS Level Control';
const OK = { status: 'success' };

function target(context: ApiContext, sessionId: string): { controller: BrowserController; page: PageEntry } {
  const session = context.engine.requireReady(sessionId);
  context.engine.touch(session.id);
  return { controller: session.controller, page: session.controller.requireActivePage() };
}

/** Waits for an element and returns the centre of its bounding box in viewport coordinates. */
async function locate(
  controller: BrowserController,
  page: PageEntry,
  selector: string,
  index: number,
  timeoutMs: number,
): Promise<{ x: number; y: number }> {
  const expression = `(() => {
    let nodes;
    try { nodes = document.querySelectorAll(${JSON.stringify(selector)}); }
    catch (error) { return { invalid: true }; }
    const node = nodes[${index}];
    if (!node) return null;
    node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await controller.evaluate<{ x: number; y: number; invalid?: boolean } | null>(page, expression);
    if (found?.invalid) throw ApiError.badRequest(`Invalid selector: ${selector}`);
    if (found) return { x: found.x, y: found.y };
    if (Date.now() >= deadline) throw new ApiError(404, `No element matches the selector: ${selector}`);
    await delay(100);
  }
}

function validateUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw ApiError.badRequest('Invalid URL.');
  }
  // Local files and the browser's own pages are deliberately not reachable through the REST API.
  if (!REST_NAVIGATION_SCHEMES.includes(url.protocol)) {
    throw ApiError.badRequest(`Unsupported URL scheme: ${url.protocol}`);
  }
  return assertNavigableUrl(raw, REST_NAVIGATION_SCHEMES);
}

export function controlRoutes(): RouteDefinition[] {
  // Everything here drives the session, except the screenshot, which only shows it.
  const scope = 'sessions:interact';
  const response = { schema: StatusResponseSchema };
  return [
    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:sessionId/screenshot',
      summary: 'Take a screenshot of the active page',
      tag: TAG,
      scope: 'sessions:view',
      response: { contentTypes: ['image/png'] },
      handler: async ({ params, reply }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        const image = await controller.captureScreenshot(page, { format: 'png' });
        return reply.type('image/png').send(image);
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/mouse/click',
      summary: 'Click at coordinates or on a selector',
      tag: TAG,
      scope,
      body: MouseClickSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        const point =
          body.selector !== undefined
            ? await locate(controller, page, body.selector, body.index ?? 0, body.timeout ?? 5000)
            : { x: body.x as number, y: body.y as number };
        await mouseClick(controller.sender(page), controller.pointer, point.x, point.y, body.button ?? 'left');
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/mouse/doubleClick',
      summary: 'Double click at coordinates',
      tag: TAG,
      scope,
      body: MouseButtonSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        await mouseClick(controller.sender(page), controller.pointer, body.x, body.y, body.button ?? 'left', 2);
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/mouse/down',
      summary: 'Press a mouse button',
      tag: TAG,
      scope,
      body: MouseButtonSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        const send = controller.sender(page);
        await mouseMove(send, controller.pointer, body.x, body.y);
        await mouseDown(send, controller.pointer, body.x, body.y, body.button ?? 'left');
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/mouse/up',
      summary: 'Release a mouse button',
      tag: TAG,
      scope,
      body: MouseButtonSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        const send = controller.sender(page);
        await mouseMove(send, controller.pointer, body.x, body.y);
        await mouseUp(send, controller.pointer, body.x, body.y, body.button ?? 'left');
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/mouse/move',
      summary: 'Move the mouse',
      tag: TAG,
      scope,
      body: CoordinatesSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        await mouseMove(controller.sender(page), controller.pointer, body.x, body.y);
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/drag-and-drop',
      summary: 'Drag from one point to another',
      tag: TAG,
      scope,
      body: DragDropSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        await dragAndDrop(
          controller.sender(page),
          controller.pointer,
          { x: body.startX, y: body.startY },
          { x: body.endX, y: body.endY },
          body.button ?? 'left',
        );
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/scroll',
      summary: 'Scroll at a position',
      tag: TAG,
      scope,
      body: ScrollSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        await scroll(controller.sender(page), controller.pointer, body);
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/keyboard/type',
      summary: 'Type text',
      tag: TAG,
      scope,
      body: TypeTextSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        await typeText(controller.sender(page), body.text, body.delay ?? 0);
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/keyboard/shortcut',
      summary: 'Press a keyboard shortcut',
      tag: TAG,
      scope,
      body: KeyboardShortcutSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        try {
          await keyboardShortcut(controller.sender(page), body.keys, body.holdTime ?? 0);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Unknown key')) {
            throw ApiError.badRequest(error.message);
          }
          throw error;
        }
        return OK;
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:sessionId/clipboard',
      summary: 'Read the session clipboard',
      tag: TAG,
      scope,
      response: { schema: ClipboardResponseSchema },
      handler: ({ params }, context) => {
        const { controller } = target(context, params['sessionId'] ?? '');
        return { data: { text: controller.clipboardText } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/clipboard',
      summary: 'Set the session clipboard',
      tag: TAG,
      scope,
      body: ClipboardSchema,
      response,
      handler: ({ params, body }, context) => {
        const { controller } = target(context, params['sessionId'] ?? '');
        controller.clipboardText = body.text;
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/copy',
      summary: 'Copy the current selection to the session clipboard',
      tag: TAG,
      scope,
      response: { schema: CopyResponseSchema },
      handler: async ({ params }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        const text = await controller.evaluate<string>(
          page,
          `(() => {
            const active = document.activeElement;
            if (active && typeof active.selectionStart === 'number' && typeof active.value === 'string' && active.type !== 'password') {
              const picked = active.value.slice(active.selectionStart, active.selectionEnd);
              if (picked) return picked;
            }
            return String(window.getSelection ? window.getSelection() : '');
          })()`,
        );
        controller.clipboardText = text ?? '';
        return { text: controller.clipboardText };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/paste',
      summary: 'Paste text at the cursor',
      tag: TAG,
      scope,
      body: PasteSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        controller.clipboardText = body.text;
        await controller.send(page, 'Input.insertText', { text: body.text });
        return OK;
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/goto',
      summary: 'Navigate the active page',
      tag: TAG,
      scope,
      body: NavigateSchema,
      response,
      handler: async ({ params, body }, context) => {
        const { controller, page } = target(context, params['sessionId'] ?? '');
        await controller.navigate(page, validateUrl(body.url));
        return OK;
      },
    }),
  ];
}

export { validateUrl };
