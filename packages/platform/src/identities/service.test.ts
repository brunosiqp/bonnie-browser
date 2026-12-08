import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { AUTH, createHarness } from '../testing/harness.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

const APP_URL = 'https://portal.example.test/';
const PASSWORD = 'synthetic-Passw0rd-4402';

function api(platform: Platform) {
  return async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const response = await platform.app.inject({ method, url, headers: AUTH, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.json() as Record<string, any> };
  };
}

async function createApplication(platform: Platform): Promise<string> {
  return (await api(platform)('POST', '/v1/applications', { source: APP_URL, name: 'Portal' })).body.data.id as string;
}

describe('auth flow URLs', () => {
  it('accepts login and verify URLs on the application host only', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const appId = await createApplication(platform);
    const flows = `/v1/applications/${appId}/auth-flows`;
    const flow = (login: unknown) => ({ name: 'Password', methods: ['username_password'], login });

    for (const login of [
      { login_url: 'https://evil.example/login' },
      { login_url: '//evil.example/login' },
      { login_url: 'https://login.portal.example.test/' },
      { login_url: 'https://portal.example.test:8443/login' },
      { login_url: 'https://portal.example.test@evil.example/login' },
      { login_url: 'javascript:alert(1)' },
      { login_url: '/login', verify: { url: 'https://evil.example/account' } },
    ]) {
      const refused = await call('POST', flows, flow(login));
      expect(refused.status, JSON.stringify(login)).toBe(400);
      expect(refused.body.error.message).toMatch(/must be on the host of the application \(portal\.example\.test\)/);
    }
    expect((await call('GET', flows)).body.data.count).toBe(0);

    const relative = await call('POST', flows, flow({ login_url: '/login', verify: { url: '/account' } }));
    expect(relative.status).toBe(200);
    const absolute = await call('POST', flows, flow({ login_url: 'https://portal.example.test/login', verify: { url: 'https://PORTAL.example.test/account' } }));
    expect(absolute.status).toBe(200);

    const id = relative.body.data.id as string;
    expect((await call('PATCH', `${flows}/${id}`, { login: { login_url: 'https://evil.example/login' } })).status).toBe(400);
    expect((await call('PATCH', `${flows}/${id}`, { login: { verify: { url: 'https://evil.example/' } } })).status).toBe(400);
    expect((await call('PATCH', `${flows}/${id}`, { name: 'Renamed' })).body.data).toMatchObject({ name: 'Renamed', login: { login_url: '/login' } });
  });

  it('refuses an inbox URL on a private, loopback or metadata address', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const flows = `/v1/applications/${await createApplication(platform)}/auth-flows`;
    const flow = (url: string) => ({ name: 'Mail code', methods: ['username_password'], login: { otp_inbox: { url } } });

    for (const url of ['http://127.0.0.1:8025/api/{account}', 'https://10.0.0.8/inbox', 'http://169.254.169.254/latest/meta-data', 'https://localhost/inbox', 'http://mail.example.test/inbox']) {
      const refused = await call('POST', flows, flow(url));
      expect(refused.status, url).toBe(400);
      expect(refused.body.error.message).toMatch(/^login\.otp_inbox\.url is not allowed/);
    }
    expect((await call('POST', flows, flow('https://mail.example.test/inbox/{account}'))).status).toBe(200);

    const local = harness.open({ otpInboxTargets: { allowPrivateTargets: true } });
    const localFlows = `/v1/applications/${await createApplication(local.platform)}/auth-flows`;
    expect((await api(local.platform)('POST', localFlows, flow('http://127.0.0.1:8025/api/{account}'))).status).toBe(200);
    expect((await api(local.platform)('POST', localFlows, flow('http://169.254.169.254/latest/meta-data'))).status).toBe(400);
  });
});

describe('identity login', () => {
  async function setUp(source = `${APP_URL}login`) {
    const { platform, driver } = harness.open();
    const call = api(platform);
    const appId = await createApplication(platform);
    const flow = await call('POST', `/v1/applications/${appId}/auth-flows`, {
      name: 'Password',
      methods: ['username_password'],
      is_recommended: true,
      login: { login_url: '/login', verify: { url: '/account' } },
    });
    const identity = await call('POST', '/v1/identities', {
      source,
      application_id: appId,
      credentials: [{ type: 'username_password', username: 'demo@acme.test', password: PASSWORD }],
    });
    expect(identity.status).toBe(200);
    return { platform, driver, flowId: flow.body.data.id as string, identityId: identity.body.data.id as string };
  }

  it('does not run a stored flow whose login URL is on another host', async () => {
    const { platform, driver, flowId, identityId } = await setUp();
    // A flow written before the rule existed, or straight into the database.
    platform.store.database
      .prepare('UPDATE auth_flows SET login = ? WHERE id = ?')
      .run(JSON.stringify({ login_url: 'https://evil.example/login', verify: { url: '/account' } }), flowId);

    const session = await platform.engine.create({});
    const outcome = await platform.identities.attach(session, identityId, { force: true });
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toMatch(/login\.login_url must be on the host of the application/);
    expect(driver.sent('Page.navigate')).toHaveLength(0);
    expect(platform.identities.scopeFor(session.id).names()).toEqual([]);
  });

  it('binds the secrets to the application host, not to the page the login starts on', async () => {
    const { platform, identityId } = await setUp('https://elsewhere.example/login');
    const session = await platform.engine.create({});
    const internals = platform.identities as unknown as {
      buildExecutor(session: unknown, controller: unknown, identity: unknown): Promise<unknown>;
    };
    await internals.buildExecutor(session, session.controller, platform.identities.requireIdentity(identityId));

    const scope = platform.identities.scopeFor(session.id);
    const name = scope.names().find((entry) => entry.endsWith('_password'));
    expect(name).toBeDefined();
    const placeholder = `<secret>${name}</secret>`;
    expect(scope.resolve(placeholder, 'https://portal.example.test/login')).toBe(PASSWORD);
    expect(() => scope.resolve(placeholder, 'https://elsewhere.example/login')).toThrow(/not allowed on elsewhere\.example/);
    expect(() => scope.resolve(placeholder, 'https://evil.example/login')).toThrow(/not allowed/);
  });
});
