import type { SessionConfig } from '@bonnie/sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MCP_VERSION, compact, guarded, image, json, resolveClient, text, type ServerOptions } from './shared.js';

/** Reduces Markdown to the text a person would read. */
export function markdownToText(markdown: string): string {
  return markdown
    .replace(/^[ \t]*(```|~~~).*$/gm, '')
    .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1- ')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(?<![\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const MAX_CONTENT_CHARS = 200_000;

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n\n[Truncated: ${value.length - max} more characters.]`;
}

/**
 * Server that drives one browser session step by step: navigate, click, type,
 * read the page and capture it. The session is created on first use unless an
 * existing one is given.
 */
export function createBrowserServer(options: ServerOptions = {}): McpServer {
  const bonnie = resolveClient(options);
  let sessionId: string | undefined = options.sessionId ?? (process.env['BONNIE_SESSION_ID'] || undefined);
  let owned = false;
  let liveViewUrl: string | undefined;
  let starting: Promise<string> | undefined;

  const ensureSession = (): Promise<string> => {
    if (sessionId) return Promise.resolve(sessionId);
    starting ??= (async () => {
      const base: SessionConfig = options.sessionConfig ?? {};
      const config: SessionConfig = {
        ...base,
        browser: { ...base.browser, ...(options.headless ? { headless: { active: true } } : {}) },
      };
      try {
        const created = await bonnie.sessions.create(config);
        sessionId = created.id;
        liveViewUrl = created.live_view_url;
        owned = true;
        return created.id;
      } finally {
        starting = undefined;
      }
    })();
    return starting;
  };

  const server = new McpServer(
    { name: 'bonnie-browser', version: MCP_VERSION },
    {
      instructions:
        'Controls one Bonnie browser session. Call browser_navigate first, read the page with browser_extract or ' +
        'browser_screenshot, then act with browser_click, browser_type and browser_press_keys. Elements are addressed ' +
        'by CSS selector or by viewport coordinates. Call browser_close when the work is done.',
    },
  );

  server.registerTool(
    'browser_navigate',
    {
      title: 'Navigate',
      description: 'Loads a URL in the active page of the session. Starts the session when none is running yet.',
      inputSchema: { url: z.string().min(1).describe('Address to load, for example https://example.com.') },
      annotations: { openWorldHint: true },
    },
    guarded(async (args) => {
      const id = await ensureSession();
      await bonnie.sessions.goto(id, args.url);
      return text(`Navigated to ${args.url}.`);
    }),
  );

  server.registerTool(
    'browser_click',
    {
      title: 'Click',
      description:
        'Clicks an element chosen by CSS selector, or a point given as x and y viewport coordinates. Pass a selector or ' +
        'both coordinates, not both forms.',
      inputSchema: {
        selector: z.string().min(1).optional().describe('CSS selector of the element to click.'),
        index: z.number().int().min(0).optional().describe('Which match to click when the selector matches several. Defaults to 0.'),
        x: z.number().optional().describe('Horizontal viewport coordinate in pixels.'),
        y: z.number().optional().describe('Vertical viewport coordinate in pixels.'),
        button: z.enum(['left', 'middle', 'right']).optional().describe('Mouse button. Defaults to left.'),
        double_click: z.boolean().optional().describe('Double-click. Needs x and y.'),
        timeout_ms: z.number().int().min(0).max(120_000).optional().describe('How long to wait for the selector to appear.'),
      },
    },
    guarded(async (args) => {
      const hasPoint = args.x !== undefined && args.y !== undefined;
      if (hasPoint === Boolean(args.selector)) throw new Error('Pass either selector, or both x and y.');
      const id = await ensureSession();
      if (hasPoint) {
        const point = compact({ x: args.x as number, y: args.y as number, button: args.button });
        if (args.double_click) await bonnie.sessions.mouse.doubleClick(id, point);
        else await bonnie.sessions.mouse.click(id, point);
        return text(`${args.double_click ? 'Double-clicked' : 'Clicked'} at (${args.x}, ${args.y}).`);
      }
      if (args.double_click) throw new Error('double_click needs x and y coordinates.');
      await bonnie.sessions.mouse.click(
        id,
        compact({ selector: args.selector as string, index: args.index, timeout: args.timeout_ms, button: args.button }),
      );
      return text(`Clicked ${args.selector}.`);
    }),
  );

  server.registerTool(
    'browser_type',
    {
      title: 'Type text',
      description:
        'Types text at the focused element. With selector the element is clicked first to focus it. Set submit to ' +
        'press Enter afterwards.',
      inputSchema: {
        text: z.string().describe('Text to type.'),
        selector: z.string().min(1).optional().describe('CSS selector of the field to focus before typing.'),
        delay_ms: z.number().int().min(0).max(2000).optional().describe('Pause between keys in milliseconds.'),
        submit: z.boolean().optional().describe('Press Enter after typing.'),
      },
    },
    guarded(async (args) => {
      const id = await ensureSession();
      if (args.selector) await bonnie.sessions.mouse.click(id, { selector: args.selector });
      await bonnie.sessions.keyboard.type(id, compact({ text: args.text, delay: args.delay_ms }));
      if (args.submit) await bonnie.sessions.keyboard.shortcut(id, { keys: ['Enter'] });
      return text(`Typed ${args.text.length} characters${args.submit ? ' and pressed Enter' : ''}.`);
    }),
  );

  server.registerTool(
    'browser_press_keys',
    {
      title: 'Press keys',
      description: 'Presses one key or several keys together, for example ["Enter"] or ["Control", "a"].',
      inputSchema: {
        keys: z.array(z.string().min(1)).min(1).max(8).describe('Key names, pressed together in the given order.'),
      },
    },
    guarded(async (args) => {
      await bonnie.sessions.keyboard.shortcut(await ensureSession(), { keys: args.keys });
      return text(`Pressed ${args.keys.join('+')}.`);
    }),
  );

  server.registerTool(
    'browser_scroll',
    {
      title: 'Scroll',
      description: 'Scrolls the page by a number of pixels. Positive delta_y scrolls down.',
      inputSchema: {
        delta_y: z.number().describe('Vertical distance in pixels; negative scrolls up.'),
        delta_x: z.number().optional().describe('Horizontal distance in pixels.'),
        x: z.number().optional().describe('Horizontal position of the pointer while scrolling. Defaults to 0.'),
        y: z.number().optional().describe('Vertical position of the pointer while scrolling. Defaults to 0.'),
      },
    },
    guarded(async (args) => {
      await bonnie.sessions.scroll(
        await ensureSession(),
        compact({ x: args.x ?? 0, y: args.y ?? 0, deltaY: args.delta_y, deltaX: args.delta_x }),
      );
      return text(`Scrolled by (${args.delta_x ?? 0}, ${args.delta_y}).`);
    }),
  );

  server.registerTool(
    'browser_extract',
    {
      title: 'Extract page content',
      description:
        'Returns the content of the active page as Markdown (default), plain text or HTML. Scripts have already run, so ' +
        'the content is what a person would see.',
      inputSchema: {
        format: z.enum(['markdown', 'text', 'html']).optional().describe('Output format. Defaults to markdown.'),
        max_chars: z.number().int().min(100).max(MAX_CONTENT_CHARS).optional().describe('Cut the output after this many characters.'),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async (args) => {
      const format = args.format ?? 'markdown';
      const raw = await bonnie.tools.fetchWebpage({
        sessionId: await ensureSession(),
        format: format === 'html' ? 'html' : 'markdown',
      });
      const content = format === 'text' ? markdownToText(raw) : raw;
      return text(clip(content, args.max_chars ?? MAX_CONTENT_CHARS) || 'The page has no readable content.');
    }),
  );

  server.registerTool(
    'browser_screenshot',
    {
      title: 'Take a screenshot',
      description: 'Returns a PNG screenshot of the active page.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guarded(async () => {
      const shot = await bonnie.sessions.screenshot(await ensureSession());
      return image(shot.data, shot.contentType.split(';')[0] ?? 'image/png');
    }),
  );

  server.registerTool(
    'browser_pages',
    {
      title: 'List open pages',
      description: 'Lists the pages (tabs) open in the session with their titles and URLs.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guarded(async () => json(await bonnie.sessions.pages(await ensureSession()))),
  );

  server.registerTool(
    'browser_session',
    {
      title: 'Describe the session',
      description:
        'Returns the id of the session this server controls and, when the server started it, the live view URL where a ' +
        'person can watch. Does not start a session.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guarded(async () =>
      json(
        sessionId
          ? compact({ session_id: sessionId, started_by_this_server: owned, live_view_url: liveViewUrl })
          : { session_id: null, message: 'No session yet. It starts with the first browser action.' },
      ),
    ),
  );

  server.registerTool(
    'browser_close',
    {
      title: 'Close the session',
      description:
        'Ends the session when this server started it. A session passed in from outside is left running and only detached.',
      inputSchema: {},
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    guarded(async () => {
      if (!sessionId) return text('No session is open.');
      const id = sessionId;
      const wasOwned = owned;
      if (wasOwned) await bonnie.sessions.delete(id);
      sessionId = undefined;
      liveViewUrl = undefined;
      owned = false;
      return text(wasOwned ? `Session ${id} ended.` : `Detached from session ${id}; it keeps running.`);
    }),
  );

  return server;
}
