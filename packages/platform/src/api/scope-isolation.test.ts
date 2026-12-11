import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { HOST, createHarness } from '../testing/harness.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

const KEYS = [
  'test-key',
  { key: 'writer', scopes: ['sessions:write'] },
  { key: 'writer-with-identities', scopes: ['sessions:write', 'identities:read'] },
  { key: 'tools', scopes: ['tools:use', 'agent:use'] },
  { key: 'tools-with-view', scopes: ['tools:use', 'agent:use', 'sessions:view'] },
  { key: 'tools-with-interact', scopes: ['tools:use', 'agent:use', 'sessions:interact'] },
  { key: 'tools-with-cdp', scopes: ['tools:use', 'agent:use', 'sessions:cdp'] },
  // A key issued by 1.0.0, before the session scope was split.
  { key: 'tools-with-control', scopes: ['tools:use', 'agent:use', 'sessions:control'] },
  { key: 'viewer', scopes: ['sessions:view'] },
  { key: 'driver', scopes: ['sessions:interact'] },
  { key: 'debugger', scopes: ['sessions:cdp'] },
  { key: 'legacy', scopes: ['sessions:control'] },
  { key: 'reader', scopes: ['sessions:read'] },
];

function api(platform: Platform) {
  return async (key: string, url: string, payload: unknown = {}, method: 'POST' | 'GET' = 'POST') => {
    const response = await platform.app.inject({
      method,
      url,
      headers: { host: HOST, 'bonnie-api-key': key },
      ...(method === 'POST' ? { payload: payload as object } : {}),
    });
    let body: Record<string, any> = {};
    try {
      body = response.json() as Record<string, any>;
    } catch {
      // Not every answer is JSON (a screenshot is an image).
    }
    return { status: response.statusCode, body };
  };
}

describe('scopes that depend on what a request asks for', () => {
  it('needs identities:read to start a session that carries an identity', async () => {
    const { platform, driver } = harness.open({ apiKeys: KEYS });
    const call = api(platform);
    const withIdentity = { identities: [{ id: 'some-identity' }] };

    for (const route of ['/v1/sessions', '/v1/sessions/async']) {
      const refused = await call('writer', route, withIdentity);
      expect(refused.status, route).toBe(403);
      expect(refused.body.error.message).toBe('The API key does not grant identities:read.');
    }
    expect(driver.launches).toHaveLength(0);

    // The scope check passes; the identity itself does not exist.
    expect((await call('writer-with-identities', '/v1/sessions', withIdentity)).status).toBe(404);
    expect((await call('test-key', '/v1/sessions', withIdentity)).status).toBe(404);
    expect(driver.launches).toHaveLength(0);

    // Sessions without an identity need nothing more than before.
    expect((await call('writer', '/v1/sessions', {})).status).toBe(200);
    expect((await call('writer', '/v1/sessions', { identities: [] })).status).toBe(200);
  });

  it('needs sessions:interact to point a tool at an existing session, and sessions:cdp to run code in it', async () => {
    const { platform } = harness.open({ apiKeys: KEYS });
    const call = api(platform);
    const session = await platform.engine.create({});
    const routes: Array<[string, unknown, string]> = [
      ['/v1/tools/fetch/webpage', {}, 'sessions:interact'],
      ['/v1/tools/screenshot', {}, 'sessions:interact'],
      ['/v1/tools/page-pdf', {}, 'sessions:interact'],
      ['/v1/tools/perform-web-task', { prompt: 'Read the page' }, 'sessions:interact'],
      ['/v1/tools/execute-code', { code: 'return 1;' }, 'sessions:cdp'],
    ];
    for (const [route, body, needed] of routes) {
      const refusedKeys = needed === 'sessions:cdp' ? ['tools', 'tools-with-view', 'tools-with-interact'] : ['tools', 'tools-with-view'];
      for (const key of refusedKeys) {
        for (const sessionId of [session.id, 'missing']) {
          const refused = await call(key, `${route}?sessionId=${sessionId}`, body);
          expect(refused.status, `${route} ${key} ${sessionId}`).toBe(403);
          expect(refused.body.error.message).toBe(`The API key does not grant ${needed}.`);
        }
      }
      const allowedKeys =
        needed === 'sessions:cdp'
          ? ['tools-with-cdp', 'tools-with-control', 'test-key']
          : ['tools-with-interact', 'tools-with-cdp', 'tools-with-control', 'test-key'];
      for (const key of allowedKeys) {
        expect((await call(key, `${route}?sessionId=missing`, body)).status, `${route} ${key}`).not.toBe(403);
      }
    }
    expect((await call('tools-with-interact', '/v1/tools/screenshot?sessionId=missing')).status).toBe(404);
    expect((await call('tools-with-cdp', '/v1/tools/execute-code?sessionId=missing', { code: 'return 1;' })).status).toBe(404);

    // Without a session id the tool scope is still enough: the request gets as far as its own validation.
    const own = await call('tools', '/v1/tools/fetch/webpage', {});
    expect(own.status).toBe(400);
    expect(own.body.error.message).toMatch(/url is required/);
  });
});

describe('the three levels of access to a running session', () => {
  it('lets view see, interact drive and only cdp reach the gateway', async () => {
    const { platform } = harness.open({ apiKeys: KEYS });
    const call = api(platform);
    const session = await platform.engine.create({});
    const base = `/v1/sessions/${session.id}`;

    const expectations: Array<{ key: string; view: boolean; interact: boolean; cdp: boolean }> = [
      { key: 'reader', view: false, interact: false, cdp: false },
      { key: 'writer', view: false, interact: false, cdp: false },
      { key: 'viewer', view: true, interact: false, cdp: false },
      { key: 'driver', view: true, interact: true, cdp: false },
      { key: 'debugger', view: true, interact: true, cdp: true },
      { key: 'legacy', view: true, interact: true, cdp: true },
      { key: 'test-key', view: true, interact: true, cdp: true },
    ];
    for (const { key, view, interact, cdp } of expectations) {
      for (const url of [`${base}/screenshot`, `${base}/pages`]) {
        const seen = await call(key, url, undefined, 'GET');
        if (view) {
          // The driver of these tests has no pixels to give; what matters is that the request got to it.
          expect(seen.status, `${key} GET ${url}`).not.toBe(403);
          if (url.endsWith('/pages')) expect(seen.status).toBe(200);
        } else {
          expect(seen.status, `${key} GET ${url}`).toBe(403);
          expect(seen.body.error.message).toBe('The API key does not grant sessions:view.');
        }
      }
      const moved = await call(key, `${base}/mouse/move`, { x: 1, y: 1 });
      expect(moved.status, `${key} mouse/move`).toBe(interact ? 200 : 403);
      if (!interact) expect(moved.body.error.message).toBe('The API key does not grant sessions:interact.');
      expect((await call(key, `${base}/clipboard`, undefined, 'GET')).status, `${key} clipboard`).toBe(interact ? 200 : 403);

      const gateway = await call(key, `/cdp/${session.id}/json/version`, undefined, 'GET');
      expect(gateway.status, `${key} gateway`).toBe(cdp ? 200 : 403);
      if (!cdp) expect(gateway.body.error.message).toBe('The API key does not grant sessions:cdp.');
    }
  });

  it('mints a token only for the access the key itself has, except on a session it created', async () => {
    const { platform } = harness.open({ apiKeys: KEYS });
    const call = api(platform);
    const foreign = await platform.engine.create({});
    const tokens = `/v1/sessions/${foreign.id}/tokens`;

    // `writer` can start and end sessions; that is not access to a session someone else runs.
    for (const [scope, needed] of [
      ['cdp', 'sessions:cdp'],
      ['live_view', 'sessions:interact'],
      ['live_view_read_only', 'sessions:view'],
    ]) {
      const refused = await call('writer', tokens, { scopes: [scope] });
      expect(refused.status, String(scope)).toBe(403);
      expect(refused.body.error.message).toBe(`The API key does not grant ${needed}.`);
    }
    expect((await call('writer', tokens)).status).toBe(403);
    expect(platform.tokens.listLive(foreign.id)).toHaveLength(0);

    const created = await call('writer', '/v1/sessions', {});
    expect(created.status).toBe(200);
    // The session it created came with these credentials already.
    expect(created.body.data.cdp_url).toContain('token=st_');
    const own = await call('writer', `/v1/sessions/${created.body.data.id}/tokens`, { scopes: ['cdp', 'live_view'] });
    expect(own.status).toBe(200);
    expect(own.body.data.tokens).toHaveLength(2);
  });
});
