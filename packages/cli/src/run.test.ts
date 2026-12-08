import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http, { type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseInputs, run, table, type CliIO, type ServeOptions } from './index.js';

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

afterEach(() => {
  seen.length = 0;
  routes = {};
});

interface Result {
  code: number;
  out: string;
  err: string;
  opened: string[];
  mcp: string[][];
}

async function bonnie(argv: string[], overrides: Partial<CliIO> = {}): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const mcp: string[][] = [];
  const code = await run(argv, {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: { BONNIE_API_URL: baseURL, BONNIE_API_KEY: 'env-key' },
    openUrl: async (url) => {
      opened.push(url);
    },
    runMcp: async (args) => {
      mcp.push([...args]);
      return 0;
    },
    createPlatform: async () => {
      throw new Error('not expected');
    },
    untilShutdown: async () => undefined,
    ...overrides,
  });
  return { code, out: out.join('\n'), err: err.join('\n'), opened, mcp };
}

const created = {
  data: { id: 's1', cdp_url: 'ws://127.0.0.1:4780/cdp?sessionId=s1&token=t', live_view_url: 'http://127.0.0.1:4780/live/s1?token=t' },
};

describe('configuration', () => {
  it('reads the address and the key from the environment', async () => {
    routes['GET /health'] = (_request, response) => send(response, 200, { status: 'ok', version: '1.0.0' });
    const result = await bonnie(['status']);
    expect(result).toMatchObject({ code: 0, out: `Platform at ${baseURL}: ok (version 1.0.0)` });
    expect(seen[0]?.headers['bonnie-api-key']).toBe('env-key');
  });

  it('lets flags override the environment', async () => {
    routes['GET /health'] = (_request, response) => send(response, 200, { status: 'ok', version: '1.0.0' });
    const result = await bonnie(['status', '--api-url', baseURL, '--api-key', 'flag-key', '--json'], {
      env: { BONNIE_API_URL: 'http://127.0.0.1:1', BONNIE_API_KEY: 'env-key' },
    });
    expect(JSON.parse(result.out)).toEqual({ url: baseURL, status: 'ok', version: '1.0.0' });
    expect(seen[0]?.headers['bonnie-api-key']).toBe('flag-key');
  });

  it('explains an unreachable platform', async () => {
    const result = await bonnie(['status'], { env: { BONNIE_API_URL: 'http://127.0.0.1:1' } });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Could not reach http:\/\/127\.0\.0\.1:1/);
    expect(result.err).toMatch(/bonnie serve/);
  });

  it('prints usage, the version and rejects unknown input', async () => {
    expect((await bonnie(['--help'])).out).toMatch(/Usage: bonnie <command>/);
    expect(await bonnie([])).toMatchObject({ code: 2 });
    expect((await bonnie(['--version'])).out).toBe('1.0.0');
    expect((await bonnie(['sessions', 'list', '--nope'])).code).toBe(2);
    expect((await bonnie(['nope'])).err).toMatch(/Unknown command "nope"/);
    expect((await bonnie(['sessions'])).err).toMatch(/Missing subcommand for "sessions". Available: create, list, get, end, open\./);
    expect((await bonnie(['sessions', 'fly'])).err).toMatch(/Unknown command "sessions fly"/);
    expect(seen).toHaveLength(0);
  });
});

describe('sessions', () => {
  it('creates a session from flags and can open its live view', async () => {
    routes['POST /v1/sessions'] = (_request, response) => send(response, 200, created);
    const result = await bonnie([
      'sessions', 'create', '--url', 'https://example.com', '--headless', '--profile', 'work', '--persist',
      '--tag', 'a', '--tag', 'b', '--no-recording', '--idle-timeout', '5', '--open',
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      `id:             s1\ncdp_url:        ${created.data.cdp_url}\nlive_view_url:  ${created.data.live_view_url}`,
    );
    expect(result.opened).toEqual([created.data.live_view_url]);
    expect(seen[0]?.body).toEqual({
      session: { initial_url: 'https://example.com', tags: ['a', 'b'], recording: { active: false }, timeout: { idle_timeout: 5 } },
      browser: { headless: { active: true }, profile: { name: 'work', persist: true } },
    });
  });

  it('prints the created session as JSON', async () => {
    routes['POST /v1/sessions'] = (_request, response) => send(response, 200, created);
    const result = await bonnie(['sessions', 'create', '--json']);
    expect(JSON.parse(result.out)).toEqual(created.data);
    expect(seen[0]?.body).toEqual({ session: {}, browser: {} });
    expect(result.opened).toEqual([]);
  });

  it('rejects invalid numbers before calling the API', async () => {
    const result = await bonnie(['sessions', 'create', '--max-duration', 'soon']);
    expect(result).toMatchObject({ code: 2, err: 'Error: --max-duration must be a number, got "soon".' });
    expect(seen).toHaveLength(0);
  });

  it('lists running sessions as a table or JSON', async () => {
    const items = [
      { session_id: 's1', status: 'running', created_at: '2026-01-01T00:00:00.000Z', tags: ['a', 'b'] },
      { session_id: 'session-2', status: 'running', created_at: '2026-01-02T00:00:00.000Z' },
    ];
    routes['GET /v1/sessions/all/status'] = (_request, response) => send(response, 200, { data: { count: 2, items } });
    const human = await bonnie(['sessions', 'list', '--tag', 'a']);
    expect(human.out).toBe(
      [
        'ID         STATUS   CREATED                   TAGS',
        's1         running  2026-01-01T00:00:00.000Z  a,b',
        'session-2  running  2026-01-02T00:00:00.000Z',
      ].join('\n'),
    );
    expect(seen[0]?.query.get('tags')).toBe('a');
    expect(JSON.parse((await bonnie(['sessions', 'list', '--json'])).out)).toEqual({ count: 2, items });

    routes['GET /v1/sessions/all/status'] = (_request, response) => send(response, 200, { data: { count: 0, items: [] } });
    expect((await bonnie(['sessions', 'list'])).out).toBe('No running sessions.');
  });

  it('lists every session with --all', async () => {
    routes['GET /v1/sessions'] = (_request, response) =>
      send(response, 200, { data: { items: [{ session_id: 's0', status: 'terminated', created_at: 'then', tags: [] }], total: 1 } });
    const result = await bonnie(['sessions', 'list', '--all', '--limit', '20']);
    expect(result.out).toContain('s0  terminated  then');
    expect(seen[0]?.query.get('limit')).toBe('20');
  });

  it('ends one, several or all sessions', async () => {
    const ended: Handler = (_request, response) => send(response, 200, { data: { status: 'terminated' } });
    routes['DELETE /v1/sessions/s1'] = ended;
    routes['DELETE /v1/sessions/s2'] = ended;
    routes['DELETE /v1/sessions/all'] = ended;
    expect((await bonnie(['sessions', 'end', 's1', 's2'])).out).toBe('Session s1 ended.\nSession s2 ended.');
    expect((await bonnie(['sessions', 'end', '--all'])).out).toBe('All sessions ended.');
    expect(seen.map((entry) => entry.path)).toEqual(['/v1/sessions/s1', '/v1/sessions/s2', '/v1/sessions/all']);
    expect(await bonnie(['sessions', 'end'])).toMatchObject({ code: 2, err: 'Error: Missing session id (or --all).' });
  });

  it('reports a session that does not exist', async () => {
    routes['DELETE /v1/sessions/nope'] = (_request, response) => apiError(response, 404, 'Session nope not found.');
    const human = await bonnie(['sessions', 'end', 'nope']);
    expect(human).toMatchObject({ code: 1, err: 'Error: Session nope not found. (HTTP 404)' });
    const json = await bonnie(['sessions', 'end', 'nope', '--json']);
    expect(JSON.parse(json.err)).toEqual({ error: { code: 404, message: 'Session nope not found. (HTTP 404)' } });
    expect(json.out).toBe('');
  });

  it('opens the live view with a fresh token', async () => {
    const url = 'http://127.0.0.1:4780/live/s1?token=fresh';
    routes['POST /v1/sessions/s1/tokens'] = (_request, response) =>
      send(response, 200, { data: { live_view_url: url, live_view_read_only_url: `${url}-ro`, tokens: [] } });
    const opened = await bonnie(['sessions', 'open', 's1']);
    expect(opened).toMatchObject({ code: 0, out: url, opened: [url] });
    expect(seen[0]?.body).toEqual({ scopes: ['live_view'] });

    const printed = await bonnie(['sessions', 'open', 's1', '--read-only', '--print', '--json']);
    expect(JSON.parse(printed.out)).toEqual({ session_id: 's1', live_view_url: `${url}-ro`, opened: false });
    expect(printed.opened).toEqual([]);
    expect(seen[1]?.body).toEqual({ scopes: ['live_view_read_only'] });
  });

  it('refuses to open something that is not a web address', async () => {
    routes['POST /v1/sessions/s1/tokens'] = (_request, response) =>
      send(response, 200, { data: { live_view_url: 'file:///etc/passwd', tokens: [] } });
    const result = await bonnie(['sessions', 'open', 's1']);
    expect(result.code).toBe(1);
    expect(result.opened).toEqual([]);
  });

  it('explains both kinds of 429 and a rejected key', async () => {
    routes['POST /v1/sessions'] = (_request, response) => apiError(response, 429, 'Too many sessions are running.');
    expect((await bonnie(['sessions', 'create'])).err).toBe(
      'Error: Too many sessions are running. End a running session first (bonnie sessions end <id>).',
    );
    routes['GET /v1/sessions/all/status'] = (_request, response) => apiError(response, 429, 'Slow down.', { 'retry-after': '120' });
    expect((await bonnie(['sessions', 'list'])).err).toBe('Error: The platform is rate limiting requests. Try again in 120 seconds.');
    routes['GET /v1/sessions/all/status'] = (_request, response) => apiError(response, 401, 'Invalid API key.');
    expect((await bonnie(['sessions', 'list'])).err).toMatch(/Invalid API key\.\nSet BONNIE_API_KEY or pass --api-key\./);
  });
});

describe('profiles', () => {
  it('lists, saves and deletes profiles', async () => {
    routes['GET /v1/profiles'] = (_request, response) =>
      send(response, 200, { data: { count: 1, items: [{ name: 'work', status: 'ready', created_at: 'now', source: 'session' }] } });
    routes['POST /v1/profiles'] = (_request, response) => send(response, 200, { data: { status: 'pending' } });
    routes['DELETE /v1/profiles/work'] = (_request, response) => send(response, 200, { data: { status: 'deleted' } });

    expect((await bonnie(['profiles', 'list'])).out).toBe('NAME  STATUS  CREATED  DESCRIPTION\nwork  ready   now');
    expect((await bonnie(['profiles', 'save', 'work', '--session', 's1'])).out).toBe('Profile work will be saved when session s1 ends.');
    expect(seen[1]?.body).toEqual({ name: 'work', session_id: 's1', source: 'session' });
    expect((await bonnie(['profiles', 'delete', 'work'])).out).toBe('Profile work deleted.');
    expect(await bonnie(['profiles', 'save', 'work'])).toMatchObject({ code: 2, err: 'Error: Missing --session <id>.' });
  });
});

describe('tasks', () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'bonnie-cli-'));
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('says so when the platform has no task routes', async () => {
    const result = await bonnie(['tasks', 'list']);
    expect(result).toMatchObject({ code: 1, err: `Error: The platform at ${baseURL} does not provide stored tasks yet (HTTP 404).` });
    routes['GET /v1/task'] = (_request, response) => apiError(response, 501, 'Not implemented.');
    expect((await bonnie(['tasks', 'list'])).err).toMatch(/does not provide stored tasks yet \(HTTP 501\)/);
  });

  it('creates a task from a file and runs it with typed inputs', async () => {
    const file = path.join(directory, 'task.ts');
    await writeFile(file, 'export default async () => 1;\n');
    routes['POST /v1/task'] = (_request, response) => send(response, 200, { data: { id: 't1', name: 'demo' } });
    routes['POST /v2/tasks/t1/run'] = (_request, response) => send(response, 200, { run_id: 'r1', status: 'success', result: 1 });
    routes['GET /v2/tasks/runs/r1/status'] = (_request, response) => send(response, 200, { run_id: 'r1', status: 'success' });

    expect((await bonnie(['tasks', 'create', 'demo', '--file', file, '--description', 'A demo'])).out).toBe('Task t1 created.');
    expect(seen[0]?.body).toEqual({ language: 'typescript', name: 'demo', code: 'export default async () => 1;\n', description: 'A demo' });

    const ran = await bonnie(['tasks', 'run', 't1', '--input', 'count=3', '--input', 'name=Ada', '--input', 'flags={"a":true}']);
    expect(ran.out).toBe('run_id:  r1\nstatus:  success\nresult:  1');
    expect(seen[1]?.body).toEqual({ input_params: { count: 3, name: 'Ada', flags: { a: true } }, sync: true });

    await bonnie(['tasks', 'run', 't1', '--no-wait']);
    expect(seen[2]?.body).toEqual({ input_params: {}, sync: false });
    expect(JSON.parse((await bonnie(['tasks', 'status', 'r1', '--json'])).out)).toEqual({ run_id: 'r1', status: 'success' });

    const missing = await bonnie(['tasks', 'create', 'demo', '--file', path.join(directory, 'missing.ts')]);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/Could not read/);
  });
});

describe('serve', () => {
  it('starts the platform, reports where it listens and stops it on shutdown', async () => {
    const calls: string[] = [];
    let options: ServeOptions | undefined;
    const result = await bonnie(['serve', '--port', '0', '--data-dir', 'some-dir'], {
      createPlatform: async (received) => {
        options = received;
        return {
          url: 'http://127.0.0.1:5555',
          apiKey: 'the-key',
          start: async () => void calls.push('start'),
          stop: async () => void calls.push('stop'),
        };
      },
    });
    expect(result.code).toBe(0);
    expect(calls).toEqual(['start', 'stop']);
    expect(options).toEqual({ dataDir: path.resolve('some-dir'), port: 0 });
    expect(result.out).toContain('Bonnie platform listening on http://127.0.0.1:5555');
    expect(result.out).toContain(path.join(path.resolve('some-dir'), 'api-key'));
    expect(result.out).not.toContain('the-key');
  });

  it('takes container settings from the environment', async () => {
    let options: ServeOptions | undefined;
    const result = await bonnie(['serve', '--data-dir', 'd'], {
      env: {
        BONNIE_HOST: '0.0.0.0',
        BONNIE_PORT: '4780',
        BONNIE_ALLOWED_HOSTS: 'bonnie, agents.internal',
        BONNIE_CHROMIUM_ARGS: '--no-sandbox --disable-dev-shm-usage',
        BONNIE_HEADLESS: '1',
      },
      createPlatform: async (received) => {
        options = received;
        return { url: 'http://0.0.0.0:4780', apiKey: 'k', start: async () => undefined, stop: async () => undefined };
      },
    });
    expect(result.code).toBe(0);
    expect(options).toEqual({
      dataDir: path.resolve('d'),
      port: 4780,
      host: '0.0.0.0',
      allowedHosts: ['bonnie', 'agents.internal'],
      chromium: { extraArgs: ['--no-sandbox', '--disable-dev-shm-usage'] },
      sessionDefaults: { headless: true },
    });
  });

  it('prints the key only when asked', async () => {    const result = await bonnie(['serve', '--data-dir', 'd', '--show-key', '--json'], {
      createPlatform: async () => ({ url: 'http://127.0.0.1:5555', apiKey: 'the-key', start: async () => undefined, stop: async () => undefined }),
    });
    expect(JSON.parse(result.out)).toMatchObject({ url: 'http://127.0.0.1:5555', api_key: 'the-key' });
  });

  it('reports a platform that cannot start', async () => {
    const result = await bonnie(['serve', '--data-dir', 'd'], {
      createPlatform: async () => {
        throw new Error('port in use');
      },
    });
    expect(result).toMatchObject({ code: 1, err: 'Error: port in use' });
  });
});

describe('mcp', () => {
  it('hands the remaining arguments to the server launcher', async () => {
    const result = await bonnie(['mcp', 'docs', '--docs', './docs', '--api-url', 'http://h']);
    expect(result.code).toBe(0);
    expect(result.mcp).toEqual([['docs', '--docs', './docs', '--api-url', 'http://h']]);
  });

  it('fails with usage for an unknown server', async () => {
    const stderr: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const { runMcpCli } = await import('@bonnie/mcp');
      const result = await bonnie(['mcp', 'nope'], { runMcp: (argv) => runMcpCli(argv) });
      expect(result.code).toBe(2);
    } finally {
      process.stderr.write = original;
    }
    expect(stderr.join('')).toMatch(/Unknown server "nope"/);
  });
});

describe('helpers', () => {
  it('parses inputs', () => {
    expect(parseInputs(['a=1', 'b=two', 'c=', 'd=x=y'])).toEqual({ a: 1, b: 'two', c: '', d: 'x=y' });
    expect(() => parseInputs(['novalue'])).toThrow(/key=value/);
  });

  it('aligns columns', () => {
    expect(table(['A', 'LONGER'], [['xxxx', 'y'], ['z', '']])).toBe('A     LONGER\nxxxx  y\nz');
  });
});
