import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AbortError,
  AuthenticationError,
  BadRequestError,
  Bonnie,
  BonnieError,
  ConcurrencyLimitError,
  ConnectionError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TimeoutError,
  parseRetryAfter,
} from './index.js';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

type Handler = (request: Seen, response: ServerResponse) => void;

let server: http.Server;
let baseURL: string;
let handler: Handler;
const seen: Seen[] = [];

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    void readBody(request).then((body) => {
      const entry: Seen = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body };
      seen.push(entry);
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

afterEach(() => {
  seen.length = 0;
});

function client(options: ConstructorParameters<typeof Bonnie>[0] = {}): Bonnie {
  return new Bonnie({ apiKey: 'test-key', baseURL, ...options });
}

describe('requests', () => {
  it('sends the API key header and a JSON body, and unwraps the data envelope', async () => {
    handler = (_request, response) => json(response, 200, { data: { id: 's1', cdp_url: 'ws://x', live_view_url: 'http://y' } });
    const session = await client().sessions.create({ browser: { headless: { active: true } } });
    expect(session.id).toBe('s1');
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.url).toBe('/v1/sessions');
    expect(seen[0]?.headers['bonnie-api-key']).toBe('test-key');
    expect(seen[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(seen[0]?.body.toString() ?? '')).toEqual({ browser: { headless: { active: true } } });
  });

  it('encodes path parameters and query strings', async () => {
    handler = (_request, response) => json(response, 200, { data: { name: 'a b' } });
    await client().profiles.retrieve('a b/c');
    expect(seen[0]?.url).toBe('/v1/profiles/a%20b%2Fc');

    handler = (_request, response) => json(response, 200, { data: { sessions: [], total: 0, page: 2, total_pages: 1 } });
    await client().sessions.list({ page: 2, limit: 20, tags: ['a', 'b'], proxy: false });
    expect(seen[1]?.url).toBe('/v1/sessions?page=2&limit=20&tags=a%2Cb&proxy=false');
  });

  it('moves sessionId to the query string for tools and returns text and binary bodies', async () => {
    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      response.end('# Title');
    };
    const markdown = await client().tools.fetchWebpage({ url: 'http://127.0.0.1/x', format: 'markdown', sessionId: 'abc' });
    expect(markdown).toBe('# Title');
    expect(seen[0]?.url).toBe('/v1/tools/fetch/webpage?sessionId=abc');
    expect(JSON.parse(seen[0]?.body.toString() ?? '')).toEqual({ url: 'http://127.0.0.1/x', format: 'markdown' });

    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="shot.png"' });
      response.end(Buffer.from([1, 2, 3]));
    };
    const image = await client().sessions.screenshot('abc');
    expect([...image.data]).toEqual([1, 2, 3]);
    expect(image.contentType).toBe('image/png');
    expect(image.filename).toBe('shot.png');
  });

  it('uploads files as multipart form data', async () => {
    handler = (_request, response) => json(response, 200, { data: { status: 'success', file_paths: ['/uploads/a.txt'] } });
    const result = await client().sessions.uploads.create('s1', { data: 'hello', filename: 'a.txt', contentType: 'text/plain' });
    expect(result.file_paths).toEqual(['/uploads/a.txt']);
    expect(seen[0]?.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    const body = seen[0]?.body.toString() ?? '';
    expect(body).toContain('name="file"; filename="a.txt"');
    expect(body).toContain('hello');
  });

  it('covers the routes of the remaining resources', async () => {
    handler = (request, response) => json(response, 200, { data: {}, echo: request.url });
    const bonnie = client();
    await bonnie.tasks.v2.run('t1', { sync: true });
    await bonnie.tasks.runByName('nightly');
    await bonnie.tasks.versions.retrieve('t1', '3');
    await bonnie.webhooks.test('w1', { event_type: 'session.ready' });
    await bonnie.events.signal('done', { ok: true });
    await bonnie.batchSessions.cancel('b1');
    await bonnie.volumes.files.stat('v1', 'dir/a.txt');
    await bonnie.identities.dynamic.start('s1', { url: 'http://127.0.0.1/login', host: '127.0.0.1' });
    await bonnie.applications.authFlows.update('a1', 'f1', { name: 'x' });
    await bonnie.tools.webTaskStatus('wf1');
    await bonnie.sessions.agent.respondToHumanIntervention('s1', { response: 'yes' });
    await bonnie.actions.run('act1', { session_id: 's1', params: { q: 'x' } });
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      'POST /v2/tasks/t1/run',
      'POST /v1/task/run/nightly',
      'GET /v1/task/t1/3',
      'POST /v1/webhooks/w1/test',
      'POST /v1/events/done',
      'PATCH /v1/batch-sessions/b1',
      'GET /v1/volumes/v1/files/stat?path=dir%2Fa.txt',
      'POST /v1/identities/dynamic/start/s1',
      'PATCH /v1/applications/a1/auth-flows/f1',
      'GET /v1/tools/perform-web-task/wf1/status',
      'POST /v1/sessions/s1/agent/respond-to-human-intervention',
      'POST /v1/site-actions/act1/run?sessionId=s1',
    ]);
    expect(JSON.parse(seen[0]?.body.toString() ?? '')).toEqual({ input_params: {}, sync: true });
  });

  it('reads the API key and base URL from the environment', () => {
    const previous = { key: process.env['BONNIE_API_KEY'], url: process.env['BONNIE_BASE_URL'] };
    process.env['BONNIE_API_KEY'] = 'env-key';
    process.env['BONNIE_BASE_URL'] = 'http://127.0.0.1:9/';
    try {
      const bonnie = new Bonnie();
      expect(bonnie.apiKey).toBe('env-key');
      expect(bonnie.baseURL).toBe('http://127.0.0.1:9');
    } finally {
      if (previous.key === undefined) delete process.env['BONNIE_API_KEY'];
      else process.env['BONNIE_API_KEY'] = previous.key;
      if (previous.url === undefined) delete process.env['BONNIE_BASE_URL'];
      else process.env['BONNIE_BASE_URL'] = previous.url;
    }
    delete process.env['BONNIE_BASE_URL'];
    expect(new Bonnie({ apiKey: 'k' }).baseURL).toBe('http://127.0.0.1:4780');
    if (previous.url !== undefined) process.env['BONNIE_BASE_URL'] = previous.url;
  });
});

describe('errors', () => {
  it('maps error statuses to typed errors with status, code and message', async () => {
    handler = (_request, response) => json(response, 401, { error: { code: 401, message: 'Missing or invalid API key.' } });
    const error = await client().sessions.listActive().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error).toBeInstanceOf(BonnieError);
    expect((error as BonnieError).status).toBe(401);
    expect((error as BonnieError).code).toBe(401);
    expect((error as BonnieError).message).toBe('Missing or invalid API key.');

    handler = (_request, response) => json(response, 404, { error: { code: 404, message: 'Session not found.' } });
    await expect(client().sessions.retrieve('nope')).rejects.toBeInstanceOf(NotFoundError);

    handler = (_request, response) => json(response, 400, { error: { code: 'invalid_body', message: 'tags: required' } });
    const bad = await client().sessions.tags.set('s1', []).catch((caught: unknown) => caught);
    expect(bad).toBeInstanceOf(BadRequestError);
    expect((bad as BonnieError).code).toBe('invalid_body');
  });

  it('tells a rate limit (429 with Retry-After) from a concurrency limit (429 without)', async () => {
    handler = (_request, response) =>
      json(response, 429, { error: { code: 429, message: 'Too many requests.' } }, { 'Retry-After': '7' });
    const limited = await client({ maxRetries: 0 }).sessions.create().catch((caught: unknown) => caught);
    expect(limited).toBeInstanceOf(RateLimitError);
    expect((limited as RateLimitError).retryAfter).toBe(7);
    expect((limited as RateLimitError).status).toBe(429);

    handler = (_request, response) => json(response, 429, { error: { code: 429, message: 'Too many sessions are running.' } });
    const busy = await client().sessions.create().catch((caught: unknown) => caught);
    expect(busy).toBeInstanceOf(ConcurrencyLimitError);
    expect(busy).not.toBeInstanceOf(RateLimitError);
    expect((busy as BonnieError).status).toBe(429);
    // A concurrency limit is never retried.
    expect(seen).toHaveLength(2);
  });

  it('parses Retry-After as seconds or as an HTTP date', () => {
    expect(parseRetryAfter('3')).toBe(3);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    const now = Date.parse('2030-01-01T00:00:00Z');
    expect(parseRetryAfter('Tue, 01 Jan 2030 00:00:10 GMT', now)).toBe(10);
  });
});

describe('retries, timeouts and cancellation', () => {
  it('retries a rate-limited request after Retry-After, for any method', async () => {
    let calls = 0;
    handler = (_request, response) => {
      calls += 1;
      if (calls === 1) return json(response, 429, { error: { code: 429, message: 'Slow down.' } }, { 'Retry-After': '0' });
      json(response, 200, { data: { id: 's2', cdp_url: '', live_view_url: '' } });
    };
    const session = await client().sessions.create();
    expect(session.id).toBe('s2');
    expect(calls).toBe(2);
  });

  it('retries 5xx with backoff for idempotent methods only', async () => {
    let calls = 0;
    handler = (_request, response) => {
      calls += 1;
      if (calls < 3) return json(response, 503, { error: { code: 503, message: 'Unavailable.' } });
      json(response, 200, { data: { count: 0, items: [] } });
    };
    const list = await client().profiles.list();
    expect(list.count).toBe(0);
    expect(calls).toBe(3);

    calls = 0;
    handler = (_request, response) => {
      calls += 1;
      json(response, 500, { error: { code: 500, message: 'Boom.' } });
    };
    await expect(client().sessions.create()).rejects.toBeInstanceOf(ServerError);
    expect(calls).toBe(1);

    calls = 0;
    await expect(client({ maxRetries: 1 }).profiles.list()).rejects.toBeInstanceOf(ServerError);
    expect(calls).toBe(2);
  });

  it('times out a slow request', async () => {
    handler = (_request, response) => {
      setTimeout(() => json(response, 200, { data: {} }), 400);
    };
    const error = await client({ maxRetries: 0 }).profiles.list({ timeout: 50 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TimeoutError);
    expect((error as BonnieError).status).toBe(0);
  });

  it('honours an AbortSignal', async () => {
    handler = (_request, response) => {
      setTimeout(() => json(response, 200, { data: {} }), 400);
    };
    const controller = new AbortController();
    const pending = client().profiles.list({ signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toBeInstanceOf(AbortError);
  });

  it('reports an unreachable server as a connection error', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const error = await new Bonnie({ apiKey: 'k', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
      .health()
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionError);
  });
});
