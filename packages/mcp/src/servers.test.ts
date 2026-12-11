import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http, { type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Bonnie } from '@bonnie/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, markdownToText, parseServerArgs, runMcpCli, type ServerKind, type ServerOptions } from './index.js';

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

type Handler = (request: Seen, response: ServerResponse) => void;

let server: http.Server;
let baseURL: string;
let routes: Record<string, Handler> = {};
const seen: Seen[] = [];
const open: Client[] = [];

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

function apiError(response: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  send(response, status, { error: { code: status, message } }, headers);
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString();
      const entry: Seen = {
        method: request.method ?? '',
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        body: raw ? (JSON.parse(raw) as unknown) : undefined,
      };
      seen.push(entry);
      const handler = routes[`${entry.method} ${entry.path}`];
      // Unknown routes answer the way the platform does.
      if (!handler) return apiError(response, 404, `Route ${entry.method} ${entry.path} not found.`);
      handler(entry, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

afterEach(async () => {
  for (const client of open.splice(0)) await client.close();
  seen.length = 0;
  routes = {};
});

async function connect(kind: ServerKind, options: ServerOptions = {}): Promise<Client> {
  const bonnie = new Bonnie({ apiKey: 'test-key', baseURL, maxRetries: 0 });
  const mcp = createServer(kind, { client: bonnie, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([mcp.connect(serverSide), client.connect(clientSide)]);
  open.push(client);
  return client;
}

interface ToolAnswer {
  isError: boolean;
  text: string;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as ToolAnswer['content'];
  return {
    isError: result.isError === true,
    content,
    text: content.map((part) => part.text ?? '').join('\n'),
  };
}

const created = { data: { id: 's1', cdp_url: 'ws://127.0.0.1/cdp?sessionId=s1&token=t', live_view_url: 'http://127.0.0.1/live/s1?token=t' } };

describe('every server', () => {
  it.each(['browser', 'platform', 'docs', 'site-actions'] as const)('%s lists tools with a description and an object input schema', async (kind) => {
    const client = await connect(kind);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(3);
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
  });

  it('rejects arguments that do not follow the input schema', async () => {
    const client = await connect('browser');
    const answer = await call(client, 'browser_navigate', { url: 42 });
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/url/);
    expect(seen).toHaveLength(0);
  });
});

describe('browser server', () => {
  it('starts a session on first use, sends the API key and reuses the session', async () => {
    routes['POST /v1/sessions'] = (_request, response) => send(response, 200, created);
    routes['POST /v1/sessions/s1/goto'] = (_request, response) => send(response, 200, { status: 'ok' });
    const client = await connect('browser', { headless: true });

    expect((await call(client, 'browser_navigate', { url: 'https://example.com' })).text).toContain('https://example.com');
    await call(client, 'browser_navigate', { url: 'https://example.org' });

    expect(seen.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      'POST /v1/sessions',
      'POST /v1/sessions/s1/goto',
      'POST /v1/sessions/s1/goto',
    ]);
    expect(seen[0]?.headers['bonnie-api-key']).toBe('test-key');
    expect(seen[0]?.body).toEqual({ browser: { headless: { active: true } } });
    expect(seen[1]?.body).toEqual({ url: 'https://example.com' });

    const session = JSON.parse((await call(client, 'browser_session')).text) as Record<string, unknown>;
    expect(session).toEqual({ session_id: 's1', started_by_this_server: true, live_view_url: created.data.live_view_url });
  });

  it('clicks by selector or by coordinates and refuses ambiguous input', async () => {
    routes['POST /v1/sessions/s9/mouse/click'] = (_request, response) => send(response, 200, { status: 'ok' });
    routes['POST /v1/sessions/s9/mouse/doubleClick'] = (_request, response) => send(response, 200, { status: 'ok' });
    const client = await connect('browser', { sessionId: 's9' });

    await call(client, 'browser_click', { selector: '#go', timeout_ms: 500 });
    await call(client, 'browser_click', { x: 10, y: 20, button: 'right' });
    await call(client, 'browser_click', { x: 1, y: 2, double_click: true });
    expect(seen.map((entry) => entry.body)).toEqual([
      { selector: '#go', timeout: 500 },
      { x: 10, y: 20, button: 'right' },
      { x: 1, y: 2 },
    ]);
    expect(seen[2]?.path).toBe('/v1/sessions/s9/mouse/doubleClick');

    const both = await call(client, 'browser_click', { selector: '#go', x: 1, y: 2 });
    expect(both.isError).toBe(true);
    expect(both.text).toMatch(/either selector, or both x and y/);
    expect((await call(client, 'browser_click', {})).isError).toBe(true);
    expect(seen).toHaveLength(3);
  });

  it('types into a focused field and submits', async () => {
    const ok: Handler = (_request, response) => send(response, 200, { status: 'ok' });
    routes['POST /v1/sessions/s9/mouse/click'] = ok;
    routes['POST /v1/sessions/s9/keyboard/type'] = ok;
    routes['POST /v1/sessions/s9/keyboard/shortcut'] = ok;
    const client = await connect('browser', { sessionId: 's9' });

    const answer = await call(client, 'browser_type', { selector: 'input[name=q]', text: 'hello', submit: true });
    expect(answer.text).toBe('Typed 5 characters and pressed Enter.');
    expect(seen.map((entry) => [entry.path, entry.body])).toEqual([
      ['/v1/sessions/s9/mouse/click', { selector: 'input[name=q]' }],
      ['/v1/sessions/s9/keyboard/type', { text: 'hello' }],
      ['/v1/sessions/s9/keyboard/shortcut', { keys: ['Enter'] }],
    ]);
  });

  it('extracts the page as markdown, text or html', async () => {
    routes['POST /v1/tools/fetch/webpage'] = (request, response) => {
      const format = (request.body as { format: string }).format;
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(format === 'html' ? '<h1>Title</h1>' : '# Title\n\nSee [the **docs**](https://example.com/docs).');
    };
    const client = await connect('browser', { sessionId: 's9' });

    expect((await call(client, 'browser_extract')).text).toBe('# Title\n\nSee [the **docs**](https://example.com/docs).');
    expect((await call(client, 'browser_extract', { format: 'text' })).text).toBe('Title\n\nSee the docs.');
    expect((await call(client, 'browser_extract', { format: 'html' })).text).toBe('<h1>Title</h1>');
    expect(seen.every((entry) => entry.query.get('sessionId') === 's9')).toBe(true);
    expect(seen.map((entry) => (entry.body as { format: string }).format)).toEqual(['markdown', 'markdown', 'html']);
  });

  it('returns a screenshot as an image and lists pages', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    routes['GET /v1/sessions/s9/screenshot'] = (_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(png);
    };
    routes['GET /v1/sessions/s9/pages'] = (_request, response) =>
      send(response, 200, { data: { count: 1, items: [{ id: 'p1', title: 'Home', url: 'https://example.com/', frontend_url: '' }] } });
    const client = await connect('browser', { sessionId: 's9' });

    const shot = await call(client, 'browser_screenshot');
    expect(shot.content[0]).toEqual({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
    const pages = JSON.parse((await call(client, 'browser_pages')).text) as { count: number; items: Array<{ title: string }> };
    expect(pages.items[0]?.title).toBe('Home');
  });

  it('ends only the session it started', async () => {
    routes['POST /v1/sessions'] = (_request, response) => send(response, 200, created);
    routes['GET /v1/sessions/s1/pages'] = (_request, response) => send(response, 200, { data: { count: 0, items: [] } });
    routes['DELETE /v1/sessions/s1'] = (_request, response) => send(response, 200, { data: { status: 'terminated' } });
    const owner = await connect('browser');
    await call(owner, 'browser_pages');
    expect((await call(owner, 'browser_close')).text).toBe('Session s1 ended.');
    expect((await call(owner, 'browser_close')).text).toBe('No session is open.');
    expect(seen.filter((entry) => entry.method === 'DELETE')).toHaveLength(1);

    seen.length = 0;
    const guest = await connect('browser', { sessionId: 'external' });
    expect((await call(guest, 'browser_close')).text).toContain('keeps running');
    expect(seen).toHaveLength(0);
  });

  it('explains API failures as tool errors', async () => {
    const client = await connect('browser', { sessionId: 'gone' });

    routes['POST /v1/sessions/gone/goto'] = (_request, response) => apiError(response, 404, 'Session gone not found.');
    const missing = await call(client, 'browser_navigate', { url: 'https://example.com' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe('Session gone not found. (HTTP 404)');

    routes['POST /v1/sessions/gone/goto'] = (_request, response) => apiError(response, 401, 'Invalid API key.');
    expect((await call(client, 'browser_navigate', { url: 'https://example.com' })).text).toBe('Invalid API key. Check BONNIE_API_KEY.');

    routes['POST /v1/sessions/gone/goto'] = (_request, response) => apiError(response, 429, 'Slow down.', { 'retry-after': '7' });
    expect((await call(client, 'browser_navigate', { url: 'https://example.com' })).text).toMatch(/Wait 7 seconds/);
  });

  it('reports the concurrency limit when a session cannot start', async () => {
    routes['POST /v1/sessions'] = (_request, response) => apiError(response, 429, 'Too many sessions are running.');
    const client = await connect('browser');
    const answer = await call(client, 'browser_screenshot');
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe('Too many sessions are running. End a running session before starting another.');
  });

  it('reports an unreachable platform', async () => {
    const bonnie = new Bonnie({ apiKey: 'k', baseURL: 'http://127.0.0.1:1', maxRetries: 0 });
    const client = await connect('browser', { client: bonnie, sessionId: 's9' });
    const answer = await call(client, 'browser_pages');
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/Could not reach http:\/\/127\.0\.0\.1:1/);
    expect(answer.text).toMatch(/BONNIE_API_URL/);
  });
});

describe('platform server', () => {
  it('creates a session from flat arguments', async () => {
    routes['POST /v1/sessions'] = (_request, response) => send(response, 200, created);
    const client = await connect('platform');
    const answer = await call(client, 'create_session', {
      initial_url: 'https://example.com',
      headless: true,
      profile_name: 'work',
      persist_profile: true,
      tags: ['a'],
      recording: false,
      idle_timeout_minutes: 5,
    });
    expect(JSON.parse(answer.text)).toEqual(created.data);
    expect(seen[0]?.body).toEqual({
      session: { initial_url: 'https://example.com', tags: ['a'], recording: { active: false }, timeout: { idle_timeout: 5 } },
      browser: { headless: { active: true }, profile: { name: 'work', persist: true } },
    });
  });

  it('lists and ends sessions', async () => {
    routes['GET /v1/sessions/all/status'] = (_request, response) =>
      send(response, 200, { data: { count: 1, items: [{ session_id: 's1', status: 'running', created_at: 'now' }] } });
    routes['DELETE /v1/sessions/s1'] = (_request, response) => send(response, 200, { data: { status: 'terminated' } });
    const client = await connect('platform');
    expect(JSON.parse((await call(client, 'list_sessions', { tags: ['x', 'y'] })).text)).toMatchObject({ count: 1 });
    expect(seen[0]?.query.get('tags')).toBe('x,y');
    expect(JSON.parse((await call(client, 'end_session', { session_id: 's1' })).text)).toEqual({ status: 'terminated' });
  });

  it('manages profiles and recordings', async () => {
    routes['POST /v1/profiles'] = (_request, response) => send(response, 200, { data: { status: 'pending' } });
    routes['DELETE /v1/profiles/work%20profile'] = (_request, response) => send(response, 200, { data: { status: 'deleted' } });
    routes['GET /v1/sessions/s1/recordings'] = (_request, response) => send(response, 200, { data: { count: 0, items: [] } });
    routes['POST /v1/sessions/s1/recordings/pause'] = (_request, response) => send(response, 200, { data: { status: 'paused' } });
    routes['DELETE /v1/sessions/s1/recordings/r1'] = (_request, response) => send(response, 200, { data: { status: 'deleted' } });
    const client = await connect('platform');

    await call(client, 'save_profile', { name: 'work', session_id: 's1' });
    expect(seen[0]?.body).toEqual({ name: 'work', session_id: 's1', source: 'session' });
    const removed = await call(client, 'delete_profile', { name: 'work profile' });
    expect(removed.isError).toBe(false);
    expect(seen[1]?.method).toBe('DELETE');

    expect(JSON.parse((await call(client, 'list_recordings', { session_id: 's1' })).text)).toEqual({ count: 0, items: [] });
    expect(JSON.parse((await call(client, 'pause_recording', { session_id: 's1' })).text)).toEqual({ status: 'paused' });
    expect((await call(client, 'delete_recording', { session_id: 's1', recording_id: 'r1' })).isError).toBe(false);
  });

  it('runs a task and reads its state', async () => {
    routes['POST /v2/tasks/t1/run'] = (_request, response) => send(response, 200, { run_id: 'r1', status: 'success', result: 3 });
    routes['GET /v2/tasks/runs/r1/status'] = (_request, response) => send(response, 200, { run_id: 'r1', status: 'success' });
    const client = await connect('platform');
    expect(JSON.parse((await call(client, 'run_task', { task_id: 't1', inputs: { n: 1 } })).text)).toMatchObject({ result: 3 });
    expect(seen[0]?.body).toEqual({ input_params: { n: 1 }, sync: true });
    await call(client, 'run_task', { task_id: 't1', wait: false });
    expect(seen[1]?.body).toEqual({ input_params: {}, sync: false });
    expect(JSON.parse((await call(client, 'get_task_run', { run_id: 'r1' })).text)).toMatchObject({ status: 'success' });
  });

  it('manages webhooks', async () => {
    routes['POST /v1/webhooks'] = (_request, response) => send(response, 200, { id: 'w1', secret: 'whsec_test' });
    routes['PATCH /v1/webhooks/w1'] = (_request, response) => send(response, 200, { id: 'w1', enabled: false });
    routes['POST /v1/webhooks/w1/test'] = (_request, response) => send(response, 200, { external_event_id: 'e1' });
    const client = await connect('platform');
    await call(client, 'create_webhook', { url: 'http://127.0.0.1:9/hook', events: ['session.completed'] });
    expect(seen[0]?.body).toEqual({ url: 'http://127.0.0.1:9/hook', subscribed_events: ['session.completed'] });
    await call(client, 'update_webhook', { webhook_id: 'w1', enabled: false });
    expect(seen[1]?.body).toEqual({ enabled: false });
    await call(client, 'test_webhook', { webhook_id: 'w1', event_type: 'session.completed' });
    expect(seen[2]?.body).toEqual({ event_type: 'session.completed' });
  });

  it('says so when the platform does not provide a feature', async () => {
    const client = await connect('platform');
    const tasks = await call(client, 'list_tasks');
    expect(tasks.isError).toBe(true);
    expect(tasks.text).toBe('This platform does not provide this feature yet (HTTP 404: Route GET /v1/task not found.)');

    routes['GET /v1/webhooks'] = (_request, response) => apiError(response, 501, 'Webhooks are not implemented.');
    const webhooks = await call(client, 'list_webhooks');
    expect(webhooks.isError).toBe(true);
    expect(webhooks.text).toMatch(/does not provide this feature yet \(HTTP 501/);
  });
});

describe('docs server', () => {
  const openapi = {
    openapi: '3.1.0',
    paths: {
      '/v1/sessions': {
        get: { summary: 'List sessions', tags: ['Sessions'] },
        post: {
          summary: 'Start a browser session',
          tags: ['Sessions'],
          requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/SessionConfig' } } } },
        },
      },
      '/v1/sessions/{session_id}': { delete: { summary: 'End a session', tags: ['Sessions'] } },
      '/v1/profiles': { get: { summary: 'List profiles', tags: ['Profiles'] } },
    },
    components: {
      schemas: {
        SessionConfig: { type: 'object', properties: { browser: { $ref: '#/components/schemas/BrowserSection' } } },
        BrowserSection: { type: 'object' },
        Unused: { type: 'object' },
      },
    },
  };
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'bonnie-docs-'));
    await writeFile(
      path.join(directory, 'guide.md'),
      '# Guide\n\nIntro.\n\n## Recording\n\nEvery session can be recorded as a video.\n\n## Profiles\n\nProfiles keep cookies.\n',
    );
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('searches local files and API endpoints together', async () => {
    routes['GET /v1/openapi.json'] = (_request, response) => send(response, 200, openapi);
    const client = await connect('docs', { docsPaths: [directory] });
    const recorded = await call(client, 'search_docs', { query: 'recorded video' });
    expect(recorded.text).toContain('## Recording');
    expect(recorded.text).toContain(path.join(directory, 'guide.md'));
    const endpoint = await call(client, 'search_docs', { query: 'start browser session', limit: 1 });
    expect(endpoint.text).toContain('## POST /v1/sessions');
    expect(endpoint.text).toContain('API endpoint');
    expect((await call(client, 'search_docs', { query: 'zzzz' })).text).toContain('No documentation section matches');
  });

  it('keeps searching local files when the platform is unreachable, and says what was skipped', async () => {
    const client = await connect('docs', { docsPaths: [directory] });
    const answer = await call(client, 'search_docs', { query: 'cookies' });
    expect(answer.isError).toBe(false);
    expect(answer.text).toContain('## Profiles');
    expect(answer.text).toContain('API endpoints were not searched');
  });

  it('fails clearly when there is nothing to search', async () => {
    const client = await connect('docs');
    const answer = await call(client, 'search_docs', { query: 'anything' });
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/Nothing to search/);
    expect(answer.text).toMatch(/--docs/);
  });

  it('reads a whole file or one section, and only configured files', async () => {
    const client = await connect('docs', { docsPaths: [directory] });
    const file = path.join(directory, 'guide.md');
    expect((await call(client, 'read_doc', { file, heading: 'profiles' })).text).toBe('## Profiles\n\nProfiles keep cookies.');
    expect((await call(client, 'read_doc', { file })).text).toContain('Every session can be recorded');
    const unknownHeading = await call(client, 'read_doc', { file, heading: 'Nope' });
    expect(unknownHeading.isError).toBe(true);
    expect(unknownHeading.text).toContain('Recording');
    const outside = await call(client, 'read_doc', { file: path.join(os.tmpdir(), 'other.md') });
    expect(outside.isError).toBe(true);
    expect(outside.text).toMatch(/not one of the configured documentation files/);
  });

  it('lists and describes endpoints from a local OpenAPI file', async () => {
    const openapiPath = path.join(directory, 'openapi.json');
    await writeFile(openapiPath, JSON.stringify(openapi));
    const client = await connect('docs', { openapiPath });

    expect((await call(client, 'list_endpoints', { tag: 'profiles' })).text).toBe('GET /v1/profiles - List profiles');
    expect((await call(client, 'list_endpoints', { search: 'end a' })).text).toBe('DELETE /v1/sessions/{session_id} - End a session');

    const described = JSON.parse((await call(client, 'get_endpoint', { method: 'post', path: '/v1/sessions' })).text) as {
      summary: string;
      schemas: Record<string, unknown>;
    };
    expect(described.summary).toBe('Start a browser session');
    expect(Object.keys(described.schemas).sort()).toEqual(['BrowserSection', 'SessionConfig']);

    const colon = await call(client, 'get_endpoint', { method: 'DELETE', path: '/v1/sessions/:session_id' });
    expect(colon.isError).toBe(false);
    const wrongMethod = await call(client, 'get_endpoint', { method: 'PUT', path: '/v1/sessions' });
    expect(wrongMethod.text).toBe('/v1/sessions does not accept PUT. It accepts: GET, POST.');
    expect((await call(client, 'get_endpoint', { method: 'GET', path: '/nope' })).text).toMatch(/No endpoint GET \/nope/);
    expect(seen).toHaveLength(0);
  });

  it('explains a missing OpenAPI file', async () => {
    const client = await connect('docs', { openapiPath: path.join(directory, 'missing.json') });
    const answer = await call(client, 'list_endpoints');
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/Could not read the OpenAPI document/);
  });
});

describe('site-actions server', () => {
  const search = {
    id: 'a1',
    host: 'shop.example',
    name: 'search',
    description: 'Search the catalogue',
    input_schema: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } },
    steps: [{ action: 'fill', target: '#q', value: '{{term}}' }],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const cart = { ...search, id: 'a2', name: 'add-to-cart', description: 'Put the open product in the cart', input_schema: null };
  const run = {
    id: 'e1',
    task_id: null,
    task_name: null,
    version: null,
    status: 'completed',
    trigger: 'site_action:search',
    input: { term: 'lamp' },
    output: { results: 3 },
    error: null,
    steps: [{ path: '0', action: 'fill', status: 'ok', duration_ms: 12 }],
    session_id: 's1',
    started_at: '2026-01-01T00:00:00.000Z',
    ended_at: '2026-01-01T00:00:01.000Z',
  };

  it('declares which tools only read', async () => {
    const client = await connect('site-actions');
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(Object.keys(hints).sort()).toEqual(['find_site_actions', 'get_site_action', 'get_site_action_run', 'run_site_action']);
    expect(hints['find_site_actions']).toEqual({ readOnlyHint: true });
    expect(hints['get_site_action']).toEqual({ readOnlyHint: true });
    expect(hints['get_site_action_run']).toEqual({ readOnlyHint: true });
    expect(hints['run_site_action']).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    const runTool = tools.find((tool) => tool.name === 'run_site_action');
    expect(runTool?.inputSchema.required).toEqual(['action_id', 'session_id']);
  });

  it('finds the actions of a site given as a host or a URL, without their steps', async () => {
    routes['GET /v1/site-actions'] = (_request, response) => send(response, 200, { data: { count: 2, items: [search, cart] } });
    const client = await connect('site-actions');

    const all = JSON.parse((await call(client, 'find_site_actions', { site: 'https://Shop.Example/cart?x=1' })).text) as {
      host: string;
      count: number;
      total: number;
      items: Array<Record<string, unknown>>;
    };
    expect(seen[0]?.query.get('host')).toBe('shop.example');
    expect(seen[0]?.headers['bonnie-api-key']).toBe('test-key');
    expect(all).toMatchObject({ host: 'shop.example', count: 2, total: 2 });
    expect(all.items[0]).toEqual({
      id: 'a1',
      host: 'shop.example',
      name: 'search',
      description: 'Search the catalogue',
      input_schema: search.input_schema,
    });

    await call(client, 'find_site_actions', { site: '127.0.0.1:4999' });
    expect(seen[1]?.query.get('host')).toBe('127.0.0.1:4999');

    const byWords = JSON.parse((await call(client, 'find_site_actions', { query: 'CART product' })).text) as {
      count: number;
      items: Array<{ id: string }>;
    };
    expect(seen[2]?.query.has('host')).toBe(false);
    expect(byWords.items.map((item) => item.id)).toEqual(['a2']);

    const limited = JSON.parse((await call(client, 'find_site_actions', { limit: 1 })).text) as { count: number; total: number };
    expect(limited).toMatchObject({ count: 1, total: 2 });
  });

  it('answers an empty list when nothing matches', async () => {
    routes['GET /v1/site-actions'] = (request, response) =>
      send(response, 200, { data: request.query.get('host') === 'other.test' ? { count: 0, items: [] } : { count: 1, items: [search] } });
    const client = await connect('site-actions');

    const noSite = await call(client, 'find_site_actions', { site: 'other.test' });
    expect(noSite.isError).toBe(false);
    expect(JSON.parse(noSite.text)).toEqual({ host: 'other.test', count: 0, total: 0, items: [] });

    const noWords = await call(client, 'find_site_actions', { site: 'shop.example', query: 'checkout' });
    expect(JSON.parse(noWords.text)).toEqual({ host: 'shop.example', count: 0, total: 0, items: [] });
  });

  it('refuses a site that is not a host or a URL before asking the platform', async () => {
    const client = await connect('site-actions');
    const answer = await call(client, 'find_site_actions', { site: 'http://' });
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/is not a host name or a URL/);
    expect(seen).toHaveLength(0);
  });

  it('gets one action in full', async () => {
    routes['GET /v1/site-actions/a1'] = (_request, response) => send(response, 200, { data: search });
    const client = await connect('site-actions');
    expect(JSON.parse((await call(client, 'get_site_action', { action_id: 'a1' })).text)).toEqual(search);
  });

  it('runs an action inside a session and reads the run again', async () => {
    routes['POST /v1/site-actions/a1/run'] = (_request, response) => send(response, 200, { data: run });
    routes['GET /v2/tasks/runs/e1/status'] = (_request, response) => send(response, 200, { data: { runId: 'e1', ...run } });
    const client = await connect('site-actions');

    const answer = await call(client, 'run_site_action', { action_id: 'a1', session_id: 's1', params: { term: 'lamp' } });
    expect(answer.isError).toBe(false);
    expect(JSON.parse(answer.text)).toMatchObject({ id: 'e1', status: 'completed', output: { results: 3 }, session_id: 's1' });
    expect(seen[0]?.query.get('sessionId')).toBe('s1');
    expect(seen[0]?.body).toEqual({ params: { term: 'lamp' } });

    await call(client, 'run_site_action', { action_id: 'a1', session_id: 's1' });
    expect(seen[1]?.body).toEqual({ params: {} });

    expect(JSON.parse((await call(client, 'get_site_action_run', { run_id: 'e1' })).text)).toMatchObject({
      runId: 'e1',
      status: 'completed',
      output: { results: 3 },
    });
  });

  it('needs a session to run in', async () => {
    const client = await connect('site-actions');
    const answer = await call(client, 'run_site_action', { action_id: 'a1' });
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/session_id/);
    expect(seen).toHaveLength(0);
  });

  it('reports parameters that do not match the input schema', async () => {
    routes['POST /v1/site-actions/a1/run'] = (_request, response) =>
      apiError(response, 400, 'The parameters do not match the input schema: term is required');
    const client = await connect('site-actions');
    const answer = await call(client, 'run_site_action', { action_id: 'a1', session_id: 's1', params: {} });
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe('The parameters do not match the input schema: term is required (HTTP 400)');

    const wrongType = await call(client, 'run_site_action', { action_id: 'a1', session_id: 's1', params: 'lamp' });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.text).toMatch(/params/);
    expect(seen).toHaveLength(1);
  });

  it('marks a run that failed as a tool error and keeps its record', async () => {
    const failedRun = { ...run, status: 'failed', output: null, error: 'Step 0 (fill): no element matches #q.' };
    routes['POST /v1/site-actions/a1/run'] = (_request, response) => send(response, 200, { data: failedRun });
    const client = await connect('site-actions');
    const answer = await call(client, 'run_site_action', { action_id: 'a1', session_id: 's1', params: { term: 'lamp' } });
    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.text)).toMatchObject({ id: 'e1', status: 'failed', error: 'Step 0 (fill): no element matches #q.' });
  });

  it('explains API failures as tool errors', async () => {
    const client = await connect('site-actions');

    routes['GET /v1/site-actions'] = (_request, response) => apiError(response, 401, 'Invalid API key.');
    const unauthorized = await call(client, 'find_site_actions', { site: 'shop.example' });
    expect(unauthorized.isError).toBe(true);
    expect(unauthorized.text).toBe('Invalid API key. Check BONNIE_API_KEY.');

    routes['POST /v1/site-actions/a1/run'] = (_request, response) => apiError(response, 403, 'This API key lacks the tasks:run scope.');
    const forbidden = await call(client, 'run_site_action', { action_id: 'a1', session_id: 's1' });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.text).toBe('This API key lacks the tasks:run scope. (HTTP 403)');

    routes['GET /v1/site-actions/nope'] = (_request, response) => apiError(response, 404, 'Site action not found.');
    const missing = await call(client, 'get_site_action', { action_id: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe('Site action not found. (HTTP 404)');

    routes['POST /v1/site-actions/a1/run'] = (_request, response) => apiError(response, 404, 'Session gone not found.');
    expect((await call(client, 'run_site_action', { action_id: 'a1', session_id: 'gone' })).text).toBe('Session gone not found. (HTTP 404)');

    const noRoute = await call(client, 'get_site_action_run', { run_id: 'e1' });
    expect(noRoute.text).toMatch(/does not provide this feature yet \(HTTP 404/);
  });
});

describe('command line', () => {
  it('parses the server name and its options', () => {
    expect(parseServerArgs(['docs', '--docs', 'a', '--docs=b', '--openapi', 'o.json'])).toEqual({
      kind: 'docs',
      options: { docsPaths: ['a', 'b'], openapiPath: 'o.json' },
      help: false,
      version: false,
    });
    expect(parseServerArgs(['browser', '--headless', '--session-id', 's1', '--api-url', 'http://h', '--api-key=k']).options).toEqual({
      headless: true,
      sessionId: 's1',
      baseURL: 'http://h',
      apiKey: 'k',
    });
    expect(parseServerArgs(['site-actions', '--api-key', 'k'])).toMatchObject({ kind: 'site-actions', options: { apiKey: 'k' } });
    expect(() => parseServerArgs(['other'])).toThrow(/Unknown server "other"/);
    expect(() => parseServerArgs(['docs', '--docs'])).toThrow(/needs a value/);
    expect(() => parseServerArgs(['docs', '--nope'])).toThrow(/Unknown option/);
  });

  it('prints usage and fails without a server name', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const streams = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };
    expect(await runMcpCli([], streams)).toBe(2);
    expect(err.join('\n')).toMatch(/Name the server to start: browser, platform, docs, site-actions\./);
    expect(await runMcpCli(['--help'], streams)).toBe(0);
    expect(out.join('\n')).toMatch(/Usage: bonnie-mcp <server>/);
  });
});

describe('markdownToText', () => {
  it('drops the markup and keeps the words', () => {
    expect(markdownToText('# Title\n\n> quote\n\n* item with `code`\n\n![alt](a.png) and _emphasis_\n\n---\n')).toBe(
      'Title\n\nquote\n\n- item with code\n\nalt and emphasis',
    );
  });
});
