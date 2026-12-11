import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { CdpTransport, DriverSession, SessionDriver } from '../engine/driver.js';
import { MIGRATIONS } from '../store/migrations.js';
import { PLATFORM_VERSION, createPlatform, type Platform, type PlatformOptions } from '../platform.js';
import { RateLimiter } from './rate-limit.js';
import type { ApiContext, RouteDefinition } from './route.js';
import { allRoutes, assertRouteScopes, buildApiServer, type ApiServerOptions } from './server.js';

/** The pieces of a platform a second API server can be built on. */
function contextOf(platform: Platform): ApiContext {
  return {
    store: platform.store,
    engine: platform.engine,
    tokens: platform.tokens,
    apiKeys: platform.apiKeys,
    gateway: platform.gateway,
    liveView: platform.liveView,
    recordings: platform.recordings,
    resources: platform.resources,
    llm: platform.llm,
    identities: platform.identities,
    agent: platform.agent,
    tasks: platform.tasks,
    version: PLATFORM_VERSION,
    routes: allRoutes(),
  };
}

function serverOptions(): ApiServerOptions {
  return {
    originPolicy: { allowedHosts: [], allowedOrigins: [] },
    requestLimiter: new RateLimiter('requests', 1000, 60_000),
    sessionLimiter: new RateLimiter('session-creation', 1000, 60_000),
  };
}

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

    it('always accepts anchor-api-key as another name of the key header', async () => {
      // No compatibility header is configured here: the alias is built in.
      const { platform } = open({ compatKeyHeaders: [] });
      const listed = await platform.app.inject({ method: 'GET', url: '/v1/sessions', headers: { host: HOST, 'anchor-api-key': 'test-key' } });
      expect(listed.statusCode).toBe(200);
      const wrong = await platform.app.inject({ method: 'GET', url: '/v1/sessions', headers: { host: HOST, 'anchor-api-key': 'nope' } });
      expect(wrong.statusCode).toBe(401);
      // Scopes apply whatever the header is called.
      const limited = { host: HOST, 'anchor-api-key': 'reader-key' };
      expect((await platform.app.inject({ method: 'GET', url: '/v1/sessions', headers: limited })).statusCode).toBe(200);
      expect((await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: limited, payload: {} })).statusCode).toBe(403);
      // The gateway reads the same headers.
      const gateway = await platform.app.inject({ method: 'GET', url: '/cdp/missing/json/version', headers: { host: HOST, 'anchor-api-key': 'test-key' } });
      expect(gateway.statusCode).toBe(404);
    });

    it('names both key headers in the default preflight answer', async () => {
      const { platform } = open({ allowedOrigins: ['https://app.example'] });
      const preflight = await platform.app.inject({
        method: 'OPTIONS',
        url: '/v1/sessions',
        headers: { host: HOST, origin: 'https://app.example', 'access-control-request-method': 'GET' },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-headers']).toBe('content-type, authorization, bonnie-api-key, anchor-api-key');
      const asked = await platform.app.inject({
        method: 'OPTIONS',
        url: '/v1/sessions',
        headers: {
          host: HOST,
          origin: 'https://app.example',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'anchor-api-key',
        },
      });
      expect(asked.headers['access-control-allow-headers']).toBe('anchor-api-key');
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
      expect(health.json()).toEqual({ status: 'ok', version: '1.0.1' });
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

      // Gateway discovery documents point back at the gateway. An API key is read from a header only,
      // and the WebSocket URL carries a session token of this session instead of the key.
      const keyInQuery = await platform.app.inject({
        method: 'GET',
        url: `/cdp/${id}/json/version/?apiKey=test-key`,
        headers: { host: HOST },
      });
      expect(keyInQuery.statusCode).toBe(401);
      expect(keyInQuery.body).not.toContain('test-key');
      const version = await platform.app.inject({ method: 'GET', url: `/cdp/${id}/json/version/`, headers: auth });
      expect(version.statusCode).toBe(200);
      expect(version.body).not.toContain('test-key');
      const debuggerUrl = new URL(version.json().webSocketDebuggerUrl);
      expect(`${debuggerUrl.origin}${debuggerUrl.pathname}`).toBe(`ws://${HOST}/cdp/${id}/devtools/browser/abc`);
      expect([...debuggerUrl.searchParams.keys()]).toEqual(['token']);
      const discoveryToken = String(debuggerUrl.searchParams.get('token'));
      expect(discoveryToken).toMatch(/^st_/);
      // The token is short-lived, good for a protocol connection to this session and nothing else.
      const check = platform.tokens.verify(discoveryToken, { sessionId: id, scopes: ['cdp'], remoteAddress: '127.0.0.1', consume: false });
      expect(check.ok).toBe(true);
      if (check.ok) {
        expect(Date.parse(check.token.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
        expect(check.token.allowedIps).toEqual(['127.0.0.1']);
      }
      expect(platform.tokens.verify(discoveryToken, { sessionId: id, scopes: ['live_view'], remoteAddress: '127.0.0.1', consume: false }).ok).toBe(false);
      expect(platform.tokens.verify(discoveryToken, { sessionId: id, scopes: ['cdp'], remoteAddress: '203.0.113.9', consume: false }).ok).toBe(false);
      // A caller that came with a session token gets that token back, not a new one.
      const withToken = await platform.app.inject({ method: 'GET', url: `/cdp/${id}/json/version?token=${discoveryToken}`, headers: { host: HOST } });
      expect(withToken.json().webSocketDebuggerUrl).toBe(`ws://${HOST}/cdp/${id}/devtools/browser/abc?token=${discoveryToken}`);
      const list = await platform.app.inject({ method: 'GET', url: `/cdp/${id}/json/list`, headers: auth });
      expect(list.json()[0].webSocketDebuggerUrl).toMatch(new RegExp(`^ws://${HOST}/cdp/${id}/devtools/page/page-1\\?token=st_`));
      expect(list.body).not.toContain('test-key');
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

      // Live view page: token required, strict CSP, framed by the platform's own origin only.
      const live = await platform.app.inject({ method: 'GET', url: `/live/${id}?token=${viewToken}`, headers: { host: HOST } });
      expect(live.statusCode).toBe(200);
      const csp = String(live.headers['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
      expect(csp).not.toContain('unsafe-inline');
      expect(csp.split('; ')).toContain("frame-ancestors 'self'");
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

  describe('trailing slashes', () => {
    it('treats a path with a trailing slash as the same route', async () => {
      const { platform } = open();
      const created = await platform.app.inject({ method: 'POST', url: '/v1/sessions/', headers: auth, payload: {} });
      expect(created.statusCode).toBe(200);
      const id: string = created.json().data.id;

      const plain = await platform.app.inject({ method: 'GET', url: '/v1/sessions', headers: auth });
      const slashed = await platform.app.inject({ method: 'GET', url: '/v1/sessions/', headers: auth });
      expect(slashed.statusCode).toBe(200);
      expect(slashed.json()).toEqual(plain.json());
      expect(slashed.json().data.total).toBe(1);
      const withQuery = await platform.app.inject({ method: 'GET', url: '/v1/sessions/?limit=10&status=ready', headers: auth });
      expect(withQuery.json().data.total).toBe(1);

      for (const url of [`/v1/sessions/${id}/`, `/v1/sessions/${id}/tags/`, '/v1/sessions/all/status/', '/v1/profiles/', '/health/']) {
        expect((await platform.app.inject({ method: 'GET', url, headers: auth })).statusCode, url).toBe(200);
      }
      // Authentication and scopes are the ones of the route, slash or not.
      expect((await platform.app.inject({ method: 'GET', url: '/v1/sessions/', headers: { host: HOST } })).statusCode).toBe(401);
      const reader = { host: HOST, 'bonnie-api-key': 'reader-key' };
      expect((await platform.app.inject({ method: 'GET', url: '/v1/sessions/', headers: reader })).statusCode).toBe(200);
      expect((await platform.app.inject({ method: 'POST', url: '/v1/sessions/', headers: reader, payload: {} })).statusCode).toBe(403);
      expect((await platform.app.inject({ method: 'GET', url: '/v1/profiles/', headers: reader })).statusCode).toBe(403);
      // A session that does not exist is still a 404 of its own.
      const missing = await platform.app.inject({ method: 'GET', url: '/v1/sessions/nope/', headers: auth });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.message).toBe('Session not found.');
    });
  });

  describe('deny by default', () => {
    const route = (extra: Partial<RouteDefinition>): RouteDefinition => ({
      method: 'GET',
      path: '/v1/probe',
      summary: 'Probe',
      tag: 'Test',
      handler: () => ({ ok: true }),
      ...extra,
    });

    it('refuses to start when a key route declares no scope', () => {
      expect(() => assertRouteScopes([route({})])).toThrow('Route GET /v1/probe declares no scope.');
      expect(() => assertRouteScopes([route({ auth: 'key' })])).toThrow(/declares no scope/);
      expect(() => assertRouteScopes([route({ scope: 'sessions:read' })])).not.toThrow();
      expect(() => assertRouteScopes([route({ auth: 'none' }), route({ auth: 'custom' })])).not.toThrow();
      // A scope nobody can hold would lock the route for everyone but `*`; a scope on a public route would be a lie.
      expect(() => assertRouteScopes([route({ scope: 'sessions:control' as never })])).toThrow(/unknown scope: sessions:control/);
      expect(() => assertRouteScopes([route({ scope: 'sessions:read', alsoRequires: ['nope:read' as never] })])).toThrow(/unknown scope: nope:read/);
      expect(() => assertRouteScopes([route({ auth: 'none', scope: 'sessions:read' })])).toThrow(/does not authenticate with an API key/);
      expect(() => assertRouteScopes(allRoutes())).not.toThrow();
    });

    it('does not build a server around a route without a scope', () => {
      const { platform } = open();
      const context = { ...contextOf(platform), routes: [...allRoutes(), route({})] };
      expect(() => buildApiServer(context, serverOptions())).toThrow(/GET \/v1\/probe declares no scope/);
    });

    it('answers 403 when a route that takes a key reaches the server without a scope', async () => {
      const { platform } = open();
      const app = buildApiServer({ ...contextOf(platform), routes: allRoutes() }, serverOptions());
      // Registered straight on the server, past the start-up check.
      app.get('/v1/unscoped', async () => ({ leaked: true }));
      app.get('/v1/unscoped-definition', { config: { definition: route({ path: '/v1/unscoped-definition' }) } }, async () => ({ leaked: true }));
      try {
        for (const url of ['/v1/unscoped', '/v1/unscoped-definition']) {
          const anonymous = await app.inject({ method: 'GET', url, headers: { host: HOST } });
          expect(anonymous.statusCode, url).toBe(401);
          for (const key of ['test-key', 'reader-key']) {
            const response = await app.inject({ method: 'GET', url, headers: { host: HOST, 'bonnie-api-key': key } });
            expect(response.statusCode, `${url} ${key}`).toBe(403);
            expect(response.body).not.toContain('leaked');
            expect(response.json().error.message).toMatch(/declares no scope/);
          }
        }
        // An unknown path is still a plain 404 for a valid key.
        expect((await app.inject({ method: 'GET', url: '/v1/nope', headers: auth })).statusCode).toBe(404);
      } finally {
        await app.close();
      }
    });

    it('requires every scope a route lists, not just the first', async () => {
      const { platform } = open({
        apiKeys: [
          'test-key',
          { key: 'agent-only', scopes: ['agent:use'] },
          { key: 'interact-only', scopes: ['sessions:interact'] },
          { key: 'agent-and-view', scopes: ['agent:use', 'sessions:view'] },
          { key: 'agent-and-interact', scopes: ['agent:use', 'sessions:interact'] },
        ],
      });
      const pause = (key: string) =>
        platform.app.inject({ method: 'POST', url: '/v1/sessions/missing/agent/pause', headers: { host: HOST, 'bonnie-api-key': key } });
      expect((await pause('agent-only')).json().error.message).toBe('The API key does not grant sessions:interact.');
      expect((await pause('agent-and-view')).json().error.message).toBe('The API key does not grant sessions:interact.');
      expect((await pause('interact-only')).json().error.message).toBe('The API key does not grant agent:use.');
      expect((await pause('agent-and-interact')).statusCode).toBe(404);
      expect((await pause('test-key')).statusCode).toBe(404);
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
    const reader = { host: HOST, 'bonnie-api-key': 'reader-key' };
    expect((await platform.app.inject({ method: 'GET', url: '/v1/openapi.json', headers: reader })).statusCode).toBe(403);
  });

  it('describes the real success status, the scopes and the 401 and 403 answers of each operation', async () => {
    const { platform } = open();
    const document = (await platform.app.inject({ method: 'GET', url: '/v1/openapi.json', headers: auth })).json();
    const operation = (route: string, method: string): Record<string, any> => document.paths[route][method];

    // The status the handler really answers with.
    for (const [route, method, status] of [
      ['/v1/webhooks', 'post', '201'],
      ['/v1/webhooks/{id}/test', 'post', '202'],
      ['/v1/agent-access', 'post', '201'],
    ] as const) {
      const responses = operation(route, method)['responses'];
      expect(responses[status], `${method} ${route}`).toBeDefined();
      expect(responses['200'], `${method} ${route}`).toBeUndefined();
      expect(responses[status].content['application/json'].schema).toBeDefined();
    }
    expect(operation('/v1/webhooks', 'get')['responses']['200']).toBeDefined();

    const known = new Set<string>(document['x-api-key-scopes']);
    expect(known.has('sessions:control')).toBe(false);
    expect(document['x-legacy-api-key-scopes']).toEqual(['sessions:control']);
    for (const [route, item] of Object.entries(document.paths as Record<string, Record<string, Record<string, any>>>)) {
      for (const [method, entry] of Object.entries(item)) {
        const label = `${method} ${route}`;
        const success = Object.keys(entry['responses']).filter((status) => status.startsWith('2'));
        expect(success, label).toHaveLength(1);
        if (entry['security'].length > 0) {
          // A route that takes an API key: the scope is machine readable and in the prose.
          const scope: string = entry['x-required-scope'];
          expect(known.has(scope), `${label}: ${scope}`).toBe(true);
          expect(entry['description'], label).toContain(`\`${scope}\``);
          expect(entry['responses']['401'], label).toBeDefined();
          expect(entry['responses']['403'].description, label).toContain(`\`${scope}\``);
          for (const extra of entry['x-required-scopes'] ?? []) expect(known.has(extra), `${label}: ${extra}`).toBe(true);
          for (const extra of entry['x-conditional-scopes'] ?? []) {
            expect(known.has(extra.scope), `${label}: ${extra.scope}`).toBe(true);
            expect(entry['description'], label).toContain(`\`${extra.scope}\` when ${extra.when}`);
          }
        } else {
          expect(entry['x-required-scope'], label).toBeUndefined();
        }
      }
    }

    expect(operation('/v1/sessions/{sessionId}/screenshot', 'get')['x-required-scope']).toBe('sessions:view');
    expect(operation('/v1/sessions/{sessionId}/goto', 'post')['x-required-scope']).toBe('sessions:interact');
    expect(operation('/v1/sessions/{session_id}/agent/pause', 'post')['x-required-scopes']).toEqual(['agent:use', 'sessions:interact']);
    expect(operation('/v1/tools/execute-code', 'post')['x-conditional-scopes']).toEqual([
      { scope: 'sessions:cdp', when: '`sessionId` runs the code in an existing session' },
    ]);
    expect(operation('/v1/sessions', 'post')['x-conditional-scopes'].map((entry: { scope: string }) => entry.scope)).toContain('identities:read');
    // Public routes list no credential errors.
    expect(operation('/health', 'get')['responses']['401']).toBeUndefined();
    expect(operation('/health', 'get')['security']).toEqual([]);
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
