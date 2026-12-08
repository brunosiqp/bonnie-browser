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
  { key: 'tools-with-control', scopes: ['tools:use', 'agent:use', 'sessions:control'] },
];

function api(platform: Platform) {
  return async (key: string, url: string, payload: unknown = {}) => {
    const response = await platform.app.inject({ method: 'POST', url, headers: { host: HOST, 'bonnie-api-key': key }, payload: payload as object });
    return { status: response.statusCode, body: response.json() as Record<string, any> };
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

  it('needs sessions:control to point a tool at an existing session', async () => {
    const { platform } = harness.open({ apiKeys: KEYS });
    const call = api(platform);
    const session = await platform.engine.create({});
    const routes: Array<[string, unknown]> = [
      ['/v1/tools/fetch/webpage', {}],
      ['/v1/tools/screenshot', {}],
      ['/v1/tools/page-pdf', {}],
      ['/v1/tools/execute-code', { code: 'return 1;' }],
      ['/v1/tools/perform-web-task', { prompt: 'Read the page' }],
    ];
    for (const [route, body] of routes) {
      for (const sessionId of [session.id, 'missing']) {
        const refused = await call('tools', `${route}?sessionId=${sessionId}`, body);
        expect(refused.status, `${route} ${sessionId}`).toBe(403);
        expect(refused.body.error.message).toBe('The API key does not grant sessions:control.');
      }
      for (const key of ['tools-with-control', 'test-key']) {
        expect((await call(key, `${route}?sessionId=missing`, body)).status, `${route} ${key}`).not.toBe(403);
      }
    }
    expect((await call('tools-with-control', '/v1/tools/screenshot?sessionId=missing')).status).toBe(404);
    expect((await call('tools-with-control', '/v1/tools/execute-code?sessionId=missing', { code: 'return 1;' })).status).toBe(404);

    // Without a session id the tool scope is still enough: the request gets as far as its own validation.
    const own = await call('tools', '/v1/tools/fetch/webpage', {});
    expect(own.status).toBe(400);
    expect(own.body.error.message).toMatch(/url is required/);
  });
});
