import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { CdpTransport, DriverSession, SessionDriver } from '../engine/driver.js';
import { MIGRATIONS } from '../store/migrations.js';
import { createPlatform, type Platform, type PlatformOptions } from '../platform.js';

/**
 * A driver without a browser: it answers protocol commands with canned
 * results. It is registered from the outside, the way a second driver would be.
 */
class FakeDriver implements SessionDriver {
  readonly name = 'fake';
  readonly capabilities = { newContexts: false, profiles: false, headless: true };
  launched = 0;
  closed = 0;

  async launch(): Promise<DriverSession> {
    this.launched += 1;
    const connect = async (): Promise<CdpTransport> => {
      const listeners: Array<(message: string) => void> = [];
      const closers: Array<() => void> = [];
      return {
        send: (raw) => {
          const message = JSON.parse(raw) as { id: number; method: string };
          let result: unknown = {};
          if (message.method === 'Target.getTargets') {
            result = { targetInfos: [{ targetId: 'page-1', type: 'page', url: 'about:blank', title: 'Blank' }] };
          } else if (message.method === 'Target.attachToTarget') {
            result = { sessionId: 'page-session-1' };
          }
          queueMicrotask(() => {
            for (const listener of listeners) listener(JSON.stringify({ id: message.id, result }));
          });
        },
        onMessage: (listener) => void listeners.push(listener),
        onClose: (listener) => void closers.push(listener),
        close: () => {
          for (const closer of closers) closer();
        },
      };
    };
    return {
      pid: null,
      connect,
      version: async () => ({ Browser: 'Fake/1.0', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/abc' }),
      targets: async () => [
        { id: 'page-1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/page-1', devtoolsFrontendUrl: '/x' },
      ],
      onExit: () => undefined,
      close: async () => {
        this.closed += 1;
      },
    };
  }
}

describe('REST API (no browser)', () => {
  const dirs: string[] = [];
  const platforms: Platform[] = [];
  const HOST = '127.0.0.1:4780';

  function open(options: Partial<PlatformOptions> = {}): { platform: Platform; driver: FakeDriver } {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-api-'));
    dirs.push(dataDir);
    const driver = new FakeDriver();
    const platform = createPlatform({
      dataDir,
      apiKeys: ['test-key', { key: 'reader-key', name: 'reader', scopes: ['sessions:read'] }],
      compatKeyHeaders: ['x-legacy-key'],
      defaultDriver: 'fake',
      ...options,
    });
    platform.engine.registerDriver('fake', driver);
    platforms.push(platform);
    return { platform, driver };
  }

  const auth = { host: HOST, 'bonnie-api-key': 'test-key' };

  afterEach(async () => {
    for (const platform of platforms.splice(0)) await platform.stop();
  });
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  describe('request origin', () => {
    let platform: Platform;
    beforeAll(() => {
      platform = open().platform;
      platforms.splice(platforms.indexOf(platform), 1);
    });
    afterAll(() => platform.stop());

    it('answers 403 to a forged Host, even with a valid key', async () => {
      for (const host of ['evil.example', 'evil.example:4780', '127.0.0.1.evil.example', '192.168.0.10:4780']) {
        const response = await platform.app.inject({
          method: 'GET',
          url: '/v1/sessions/all/status',
          headers: { host, 'bonnie-api-key': 'test-key' },
        });
        expect(response.statusCode, host).toBe(403);
        expect(response.json()).toEqual({ error: { code: 403, message: 'Host not allowed.' } });
      }
    });

    it('answers 403 to a forged Host on the public health route too', async () => {
      const response = await platform.app.inject({ method: 'GET', url: '/health', headers: { host: 'evil.example' } });
      expect(response.statusCode).toBe(403);
    });

    it('answers 403 to a foreign Origin, even with a valid key', async () => {
      for (const origin of ['https://evil.example', 'http://127.0.0.1:9999', 'http://localhost:4780', 'null']) {
        const response = await platform.app.inject({
          method: 'POST',
          url: '/v1/sessions',
          headers: { ...auth, origin },
          payload: {},
        });
        expect(response.statusCode, origin).toBe(403);
        expect(response.json()).toEqual({ error: { code: 403, message: 'Origin not allowed.' } });
      }
      expect(platform.engine.list()).toHaveLength(0);
    });

    it('accepts loopback hosts and its own origin', async () => {
      for (const host of ['127.0.0.1:4780', 'localhost:4780', '[::1]:4780']) {
        const response = await platform.app.inject({
          method: 'GET',
          url: '/v1/sessions/all/status',
          headers: { host, 'bonnie-api-key': 'test-key', origin: `http://${host}` },
        });
        expect(response.statusCode, host).toBe(200);
      }
    });

    it('accepts configured origins and answers their preflight', async () => {
      const { platform: other } = open({ allowedOrigins: ['https://app.example'] });
      const preflight = await other.app.inject({
        method: 'OPTIONS',
        url: '/v1/sessions',
        headers: { host: HOST, origin: 'https://app.example', 'access-control-request-method': 'POST' },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe('https://app.example');
      const blocked = await other.app.inject({
        method: 'OPTIONS',
        url: '/v1/sessions',
        headers: { host: HOST, origin: 'https://evil.example', 'access-control-request-method': 'POST' },
      });
      expect(blocked.statusCode).toBe(403);
    });
  });

  describe('authentication', () => {
    it('requires a key and uses the reference error format', async () => {
      const { platform } = open();
      const missing = await platform.app.inject({ method: 'GET', url: '/v1/sessions', headers: { host: HOST } });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toEqual({ error: { code: 401, message: 'Missing or invalid API key.' } });

      const wrong = await platform.app.inject({
        method: 'GET',
        url: '/v1/sessions',
        headers: { host: HOST, 'bonnie-api-key': 'wrong' },
      });
      expect(wrong.statusCode).toBe(401);

      const unknownRoute = await platform.app.inject({ method: 'GET', url: '/v1/nope', headers: { host: HOST } });
      expect(unknownRoute.statusCode).toBe(401);
    });

    it('accepts the header, a bearer token and configured compatibility headers', async () => {
      const { platform } = open();
      for (const headers of [
        { 'bonnie-api-key': 'test-key' },
        { authorization: 'Bearer test-key' },
        { 'x-legacy-key': 'test-key' },
      ]) {
        const response = await platform.app.inject({
          method: 'GET',
          url: '/v1/sessions',
          headers: { host: HOST, ...headers },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ data: { sessions: [], total: 0, page: 1, total_pages: 1 } });
      }
      const unconfigured = await platform.app.inject({
        method: 'GET',
        url: '/v1/sessions',
        headers: { host: HOST, 'x-other-key': 'test-key' },
      });
      expect(unconfigured.statusCode).toBe(401);
    });

    it('enforces key scopes', async () => {
      const { platform } = open();
      const headers = { host: HOST, 'bonnie-api-key': 'reader-key' };
      expect((await platform.app.inject({ method: 'GET', url: '/v1/sessions', headers })).statusCode).toBe(200);
      const denied = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers, payload: {} });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.message).toContain('sessions:write');
      expect((await platform.app.inject({ method: 'GET', url: '/v1/profiles', headers })).statusCode).toBe(403);
    });

    it('keeps health public and answers 404 in the same format', async () => {
      const { platform } = open();
      const health = await platform.app.inject({ method: 'GET', url: '/health', headers: { host: HOST } });
      expect(health.json()).toEqual({ status: 'ok', version: '1.0.0' });
      const missing = await platform.app.inject({ method: 'GET', url: '/v1/nope', headers: auth });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe(404);
    });
  });

  describe('limits', () => {
    it('answers 429 with Retry-After when the rate limit is hit', async () => {
      const { platform } = open({ rateLimit: { requestsPerMinute: 3 } });
      for (let index = 0; index < 3; index += 1) {
        expect((await platform.app.inject({ method: 'GET', url: '/v1/profiles', headers: auth })).statusCode).toBe(200);
      }
      const limited = await platform.app.inject({ method: 'GET', url: '/v1/profiles', headers: auth });
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(limited.headers['ratelimit']).toMatch(/^"requests"; r=0; t=\d+$/);
      expect(limited.json()).toEqual({ error: { code: 429, message: 'Rate limit exceeded.' } });
      // Another key has its own budget.
      const other = await platform.app.inject({
        method: 'GET',
        url: '/v1/sessions',
        headers: { host: HOST, 'bonnie-api-key': 'reader-key' },
      });
      expect(other.statusCode).toBe(200);
    });

    it('answers 429 with Retry-After when sessions are created too fast', async () => {
      const { platform } = open({ rateLimit: { sessionCreationsPerMinute: 1 } });
      const first = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: auth, payload: {} });
      expect(first.statusCode).toBe(200);
      const second = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: auth, payload: {} });
      expect(second.statusCode).toBe(429);
      expect(second.headers['retry-after']).toBeDefined();
      expect(second.json().error.message).toBe('Session creation rate limit exceeded.');
    });

    it('answers 429 without Retry-After when the concurrency limit is hit', async () => {
      const { platform, driver } = open({ maxConcurrentSessions: 1 });
      const first = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: auth, payload: {} });
      expect(first.statusCode).toBe(200);
      const second = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: auth, payload: {} });
      expect(second.statusCode).toBe(429);
      expect(second.headers['retry-after']).toBeUndefined();
      expect(second.json().error.message).toMatch(/Concurrent session limit/);

      // Ending the session frees the slot.
      const ended = await platform.app.inject({
        method: 'DELETE',
        url: `/v1/sessions/${first.json().data.id}`,
        headers: auth,
      });
      expect(ended.json()).toEqual({ data: { status: 'success' } });
      expect(driver.closed).toBe(1);
      const third = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: auth, payload: {} });
      expect(third.statusCode).toBe(200);
    });
  });

  describe('sessions on a registered driver', () => {
    it('creates, lists, tags, mints tokens for and ends a session', async () => {
      const { platform } = open();
      const created = await platform.app.inject({
        method: 'POST',
        url: '/v1/sessions',
        headers: auth,
        payload: { session: { tags: ['one'], recording: { active: false } }, browser: { headless: { active: true } } },
      });
      expect(created.statusCode).toBe(200);
      const { id, cdp_url: cdpUrl, live_view_url: liveViewUrl } = created.json().data;
      expect(cdpUrl).toMatch(new RegExp(`^ws://${HOST}/cdp\\?sessionId=${id}&token=st_`));
      expect(liveViewUrl).toMatch(new RegExp(`^http://${HOST}/live/${id}\\?token=st_`));
      expect(cdpUrl).not.toContain('test-key');

      const status = await platform.app.inject({ method: 'GET', url: '/v1/sessions/all/status?tags=one', headers: auth });
      expect(status.json().data).toMatchObject({ count: 1, items: [{ session_id: id, status: 'ready', tags: ['one'] }] });
      const filtered = await platform.app.inject({ method: 'GET', url: '/v1/sessions/all/status?tags=two', headers: auth });
      expect(filtered.json().data.count).toBe(0);

      const put = await platform.app.inject({
        method: 'PUT',
        url: `/v1/sessions/${id}/tags`,
        headers: auth,
        payload: { tags: ['two', 'three'] },
      });
      expect(put.json()).toMatchObject({ success: true });
      expect((await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/tags`, headers: auth })).json()).toEqual({
        tags: ['two', 'three'],
      });
      await platform.app.inject({ method: 'DELETE', url: `/v1/sessions/${id}/tags`, headers: auth });
      expect((await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/tags`, headers: auth })).json()).toEqual({
        tags: null,
      });
      const badTags = await platform.app.inject({ method: 'PUT', url: `/v1/sessions/${id}/tags`, headers: auth, payload: {} });
      expect(badTags.statusCode).toBe(400);

      const pages = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/pages`, headers: auth });
      expect(pages.json().data).toMatchObject({ count: 1, items: [{ id: 'page-1', url: 'about:blank' }] });

      // Tokens: mint, list, get, revoke.
      const minted = await platform.app.inject({
        method: 'POST',
        url: `/v1/sessions/${id}/tokens`,
        headers: auth,
        payload: { scopes: ['cdp', 'live_view_read_only'], expires_in: 120 },
      });
      expect(minted.statusCode).toBe(200);
      const mintedData = minted.json().data;
      expect(mintedData.cdp_url).toMatch(/^ws:\/\/127\.0\.0\.1:4780\/cdp\?token=st_/);
      expect(mintedData.live_view_read_only_url).toContain(`/live/${id}?token=st_`);
      expect(mintedData.live_view_url).toBeUndefined();
      expect(mintedData.tokens).toHaveLength(2);
      const tokenId: string = mintedData.tokens[0].id;

      const listed = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/tokens`, headers: auth });
      // Two from creation, two minted now; secrets are never listed.
      expect(listed.json().data.tokens).toHaveLength(4);
      expect(listed.body).not.toContain('st_');
      const one = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/tokens/${tokenId}`, headers: auth });
      expect(one.json().data).toMatchObject({ id: tokenId, scope: 'cdp' });
      const revoked = await platform.app.inject({ method: 'DELETE', url: `/v1/sessions/${id}/tokens/${tokenId}`, headers: auth });
      expect(revoked.statusCode).toBe(200);
      expect((await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/tokens/${tokenId}`, headers: auth })).statusCode).toBe(404);
      const badIps = await platform.app.inject({
        method: 'POST',
        url: `/v1/sessions/${id}/tokens`,
        headers: auth,
        payload: { allowed_ips: ['nope'] },
      });
      expect(badIps.statusCode).toBe(400);

      // Gateway discovery documents point back at the gateway and keep the credential.
      const version = await platform.app.inject({
        method: 'GET',
        url: `/cdp/${id}/json/version/?apiKey=test-key`,
        headers: { host: HOST },
      });
      expect(version.json().webSocketDebuggerUrl).toBe(`ws://${HOST}/cdp/${id}/devtools/browser/abc?apiKey=test-key`);
      const list = await platform.app.inject({ method: 'GET', url: `/cdp/${id}/json/list`, headers: auth });
      expect(list.json()[0].webSocketDebuggerUrl).toBe(`ws://${HOST}/cdp/${id}/devtools/page/page-1`);
      expect(list.json()[0].devtoolsFrontendUrl).toBeUndefined();
      const denied = await platform.app.inject({ method: 'GET', url: `/cdp/${id}/json/version`, headers: { host: HOST } });
      expect(denied.statusCode).toBe(401);
      const viewToken = new URL(mintedData.live_view_read_only_url).searchParams.get('token');
      const wrongScope = await platform.app.inject({
        method: 'GET',
        url: `/cdp/${id}/json/version?token=${viewToken}`,
        headers: { host: HOST },
      });
      expect(wrongScope.statusCode).toBe(403);

      // Live view page: token required, strict CSP, embeddable.
      const live = await platform.app.inject({ method: 'GET', url: `/live/${id}?token=${viewToken}`, headers: { host: HOST } });
      expect(live.statusCode).toBe(200);
      const csp = String(live.headers['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).toContain('frame-ancestors');
      expect(live.headers['x-frame-options']).toBeUndefined();
      expect(live.body).not.toContain(String(viewToken));
      expect((await platform.app.inject({ method: 'GET', url: `/live/${id}`, headers: { host: HOST } })).statusCode).toBe(401);
      expect((await platform.app.inject({ method: 'GET', url: `/live/${id}?token=wrong`, headers: { host: HOST } })).statusCode).toBe(401);

      const detail = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth });
      expect(detail.json().data).toMatchObject({ session_id: id, status: 'ready', driver: 'fake', tags: [] });
      expect(detail.json().data.history.map((event: { type: string }) => event.type)).toEqual([
        'queued',
        'provisioning',
        'configuring',
        'ready',
      ]);

      const ended = await platform.app.inject({ method: 'DELETE', url: '/v1/sessions/all', headers: auth });
      expect(ended.json().data.status).toBe('success');
      const after = await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth });
      expect(after.json().data).toMatchObject({ status: 'terminated', end_reason: 'requested' });
      // Tokens die with the session.
      expect((await platform.app.inject({ method: 'GET', url: `/live/${id}?token=${viewToken}`, headers: { host: HOST } })).statusCode).toBe(401);
      expect((await platform.app.inject({ method: 'GET', url: `/v1/sessions/${id}/pages`, headers: auth })).statusCode).toBe(400);
      expect((await platform.app.inject({ method: 'GET', url: '/v1/sessions/unknown/pages', headers: auth })).statusCode).toBe(404);

      const page = await platform.app.inject({ method: 'GET', url: '/v1/sessions?limit=10&status=terminated', headers: auth });
      expect(page.json().data).toMatchObject({ total: 1, page: 1, total_pages: 1 });
      expect(page.json().data.sessions[0]).toMatchObject({ id, headless: true, recording: false, api_key_name: 'default' });
      const history = await platform.app.inject({ method: 'GET', url: '/v1/sessions/history?metrics=session_count,session_hours', headers: auth });
      expect(history.json().summary.total_sessions).toBe(1);
      expect(history.json().data[0].session_count).toBe(1);
    });

    it('creates sessions asynchronously and reports progress', async () => {
      const { platform } = open();
      const accepted = await platform.app.inject({ method: 'POST', url: '/v1/sessions/async', headers: auth });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json().data).toMatchObject({ status: 'pending', session_id: null });
      const requestId: string = accepted.json().data.request_id;

      let status: Record<string, any> = {};
      for (let attempt = 0; attempt < 100; attempt += 1) {
        status = (
          await platform.app.inject({ method: 'GET', url: `/v1/sessions/async/${requestId}/status`, headers: auth })
        ).json().data;
        if (status['status'] === 'ready') break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(status).toMatchObject({ request_id: requestId, status: 'ready', progress: { current_phase: 'ready' } });
      expect(status['session'].cdp_url).toContain('/cdp?sessionId=');
      expect(status['session'].live_view_url).toContain('/live/');
      const unknown = await platform.app.inject({ method: 'GET', url: '/v1/sessions/async/nope/status', headers: auth });
      expect(unknown.statusCode).toBe(404);
    });

    it('validates the session configuration', async () => {
      const { platform } = open();
      const invalid = await platform.app.inject({
        method: 'POST',
        url: '/v1/sessions',
        headers: auth,
        payload: { browser: { viewport: { width: 'wide' } } },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.message).toContain('browser.viewport.width');
      const malformed = await platform.app.inject({
        method: 'POST',
        url: '/v1/sessions',
        headers: { ...auth, 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(malformed.statusCode).toBe(400);
      const noProfiles = await platform.app.inject({
        method: 'POST',
        url: '/v1/sessions',
        headers: auth,
        payload: { browser: { profile: { name: 'p', persist: true } } },
      });
      expect(noProfiles.statusCode).toBe(400);
    });
  });

  it('serves an OpenAPI 3.1 document generated from the routes', async () => {
    const { platform } = open();
    const response = await platform.app.inject({ method: 'GET', url: '/v1/openapi.json', headers: auth });
    expect(response.statusCode).toBe(200);
    const document = response.json();
    expect(document.openapi).toBe('3.1.0');
    expect(document.components.securitySchemes.api_key_header.name).toBe('bonnie-api-key');
    for (const [route, method] of [
      ['/v1/sessions', 'post'],
      ['/v1/sessions/async/{request_id}/status', 'get'],
      ['/v1/sessions/{session_id}/tokens/{token_id}', 'delete'],
      ['/v1/sessions/{sessionId}/mouse/doubleClick', 'post'],
      ['/v1/sessions/{sessionId}/drag-and-drop', 'post'],
      ['/v1/sessions/{session_id}/recordings/primary/fetch', 'get'],
      ['/v1/tools/fetch/webpage', 'post'],
      ['/v1/tools/page-pdf', 'post'],
      ['/v1/profiles/{name}', 'delete'],
      ['/health', 'get'],
    ] as const) {
      expect(document.paths[route]?.[method], `${method} ${route}`).toBeDefined();
    }
    const create = document.paths['/v1/sessions'].post;
    expect(create.requestBody.content['application/json'].schema.properties.browser.properties.viewport).toBeDefined();
    expect(create.responses['429'].headers['Retry-After']).toBeDefined();
    expect(document.paths['/v1/sessions/{sessionId}/scroll'].post.requestBody.content['application/json'].schema.required).toContain('deltaY');
    expect((await platform.app.inject({ method: 'GET', url: '/v1/openapi.json', headers: { host: HOST } })).statusCode).toBe(401);
  });

  it('keeps the schema version in PRAGMA user_version', async () => {
    const { platform } = open();
    expect(platform.store.schemaVersion).toBe(MIGRATIONS.length);
    const database = platform.store.paths.database;
    const dataDir = platform.store.paths.root;
    await platform.stop();
    platforms.splice(platforms.indexOf(platform), 1);

    const raw = new DatabaseSync(database);
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    expect(tables).toEqual(
      expect.arrayContaining(['api_keys', 'sessions', 'session_events', 'session_tokens', 'profiles', 'recordings', 'audit_events']),
    );
    // A database from a newer build is refused instead of being damaged.
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    raw.close();
    expect(() => createPlatform({ dataDir, apiKeys: ['test-key'] })).toThrow(/newer than this build/);
  });
});
