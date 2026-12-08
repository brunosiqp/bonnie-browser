import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { AUTH, HOST, createHarness } from '../testing/harness.js';
import type { PlatformEvent } from './event-bus.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

const PUBLIC = { host: HOST };

function api(platform: Platform) {
  return async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = AUTH) => {
    const response = await platform.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.json() as Record<string, any> };
  };
}

const bearer = (token: string): Record<string, string> => ({ host: HOST, authorization: `Bearer ${token}` });

describe('agent access pairing', () => {
  it('goes from request to approval to a scoped API key that is handed out once', async () => {
    const { platform } = harness.open();
    const events: PlatformEvent[] = [];
    platform.events.subscribe((event) => events.push(event));
    const call = api(platform);

    const requested = await call('POST', '/v1/agent-access', { agent_name: 'Research helper', scopes: ['sessions:read', 'tools:use'] }, PUBLIC);
    expect(requested.status).toBe(201);
    const { request_id: id, user_code: code, poll_token: pollToken } = requested.body.data;
    expect(requested.body.data.status).toBe('pending');
    expect(code).toMatch(/^[B-DF-HJ-NP-TV-XZ2-9]{4}-[B-DF-HJ-NP-TV-XZ2-9]{4}$/);
    expect(requested.body.data.challenge_url).toBe(`http://${HOST}/v1/agent-access/challenge?request_id=${id}`);

    const pending = await call('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, bearer(pollToken));
    expect(pending.body.data).toEqual({ request_id: id, status: 'pending', scopes: ['sessions:read', 'tools:use'] });

    const listed = await call('GET', '/v1/agent-access');
    expect(listed.body.data.items[0]).toMatchObject({ id, agent_name: 'Research helper', status: 'pending' });
    // A key that can list requests must not learn the code that approves them.
    expect(listed.body.data.items[0].user_code).toBeUndefined();
    expect(JSON.stringify(listed.body)).not.toContain(code);

    expect((await call('POST', `/v1/agent-access/${id}/approve`, { user_code: 'BBBB-BBBB' })).status).toBe(403);
    const approved = await call('POST', `/v1/agent-access/${id}/approve`, { user_code: code.toLowerCase() });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: 'approved' });
    expect(approved.body.data.user_code).toBeUndefined();
    expect((await call('POST', `/v1/agent-access/${id}/approve`, { user_code: code })).status).toBe(409);

    const collected = await call('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, bearer(pollToken));
    expect(collected.body.data.status).toBe('approved');
    const apiKey = collected.body.data.api_key as string;
    expect(apiKey).toMatch(/^bk_/);
    // The poll token is spent: the key cannot be fetched a second time.
    expect((await call('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, bearer(pollToken))).status).toBe(401);

    const agent = { host: HOST, 'bonnie-api-key': apiKey };
    expect((await call('GET', '/v1/sessions/all/status', undefined, agent)).status).toBe(200);
    expect((await call('POST', '/v1/sessions', {}, agent)).status).toBe(403);
    expect((await call('GET', '/v1/agent-access', undefined, agent)).status).toBe(403);

    expect(events.map((event) => event.type)).toEqual(['agent_access.requested', 'agent_access.approved']);
    expect(JSON.stringify(platform.store.database.prepare('SELECT * FROM agent_access_requests').all())).not.toContain(pollToken);
    expect(JSON.stringify(platform.store.listAuditEvents())).not.toContain(apiKey);

    expect((await call('DELETE', `/v1/agent-access/${id}`)).status).toBe(200);
    expect((await call('GET', '/v1/sessions/all/status', undefined, agent)).status).toBe(401);
    expect((await call('GET', '/v1/agent-access')).body.data.items[0].status).toBe('revoked');
  });

  it('tells a denied agent so and issues nothing', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const { request_id: id, poll_token: pollToken } = (await call('POST', '/v1/agent-access', { agent_name: 'Scraper' }, PUBLIC)).body.data;
    const keysBefore = platform.store.listApiKeys().length;
    const denied = await call('POST', `/v1/agent-access/${id}/deny`);
    expect(denied.body.data.status).toBe('denied');
    expect(denied.body.data.user_code).toBeUndefined();
    const poll = await call('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, bearer(pollToken));
    expect(poll.body.data).toMatchObject({ status: 'denied' });
    expect(poll.body.data.api_key).toBeUndefined();
    expect(platform.store.listApiKeys()).toHaveLength(keysBefore);
    expect((await call('POST', `/v1/agent-access/${id}/approve`, { user_code: 'BBBB-BBBB' })).status).toBe(409);
  });

  it('defaults to session scopes and never grants more than the approver holds', async () => {
    const { platform } = harness.open({ apiKeys: ['test-key', { key: 'limited', scopes: ['agent_access:*', 'sessions:read'] }] });
    const call = api(platform);
    const limited = { host: HOST, 'bonnie-api-key': 'limited' };

    const defaults = (await call('POST', '/v1/agent-access', { agent_name: 'Default' }, PUBLIC)).body.data;
    const view = (await call('GET', '/v1/agent-access')).body.data.items[0];
    expect(view.scopes).toEqual(['sessions:read', 'sessions:write', 'sessions:control', 'tools:use']);
    const refused = await call('POST', `/v1/agent-access/${defaults.request_id}/approve`, { user_code: defaults.user_code }, limited);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toMatch(/cannot grant sessions:write/);
    expect((await call('GET', '/v1/agent-access')).body.data.items[0].status).toBe('pending');

    expect((await call('POST', '/v1/agent-access', { agent_name: 'Greedy', scopes: ['*'] }, PUBLIC)).status).toBe(400);
    expect((await call('POST', '/v1/agent-access', { agent_name: 'Typo', scopes: ['sessions:everything'] }, PUBLIC)).status).toBe(400);
    expect((await call('POST', '/v1/agent-access', {}, PUBLIC)).status).toBe(400);
  });

  it('answers the same way for an unknown request and for a wrong poll token', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const { request_id: id } = (await call('POST', '/v1/agent-access', { agent_name: 'Agent' }, PUBLIC)).body.data;
    const wrong = await call('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, bearer('bap_wrong'));
    const unknown = await call('GET', '/v1/agent-access/challenge?request_id=aar_unknown', undefined, bearer('bap_wrong'));
    const none = await call('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, PUBLIC);
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
    expect(none.body).toEqual(wrong.body);
    expect((await call('GET', '/v1/agent-access/challenge', undefined, PUBLIC)).status).toBe(400);
  });

  it('expires undecided requests and limits how many can wait', async () => {
    let now = Date.now();
    const { platform } = harness.open({ resources: { agentAccess: { requestTtlMs: 1000, maxPending: 2, now: () => now } } });
    const call = api(platform);
    const first = (await call('POST', '/v1/agent-access', { agent_name: 'One' }, PUBLIC)).body.data;
    await call('POST', '/v1/agent-access', { agent_name: 'Two' }, PUBLIC);
    const full = await call('POST', '/v1/agent-access', { agent_name: 'Three' }, PUBLIC);
    expect(full.status).toBe(429);

    now += 1500;
    expect((await call('GET', `/v1/agent-access/challenge?request_id=${first.request_id}`, undefined, bearer(first.poll_token))).body.data.status).toBe('expired');
    expect((await call('POST', `/v1/agent-access/${first.request_id}/approve`, { user_code: first.user_code })).status).toBe(409);
    expect((await call('POST', '/v1/agent-access', { agent_name: 'Three' }, PUBLIC)).status).toBe(201);
  });

  it('drops an approval whose key was not collected before a restart', async () => {
    const first = harness.open();
    const call = api(first.platform);
    const { request_id: id, user_code: code, poll_token: pollToken } = (await call('POST', '/v1/agent-access', { agent_name: 'Slow' }, PUBLIC)).body.data;
    const approved = await call('POST', `/v1/agent-access/${id}/approve`, { user_code: code });
    const keyId = approved.body.data.api_key_id as string;
    await first.platform.stop();

    const second = harness.open({ dataDir: first.dataDir, port: 0 });
    await second.platform.start();
    const again = api(second.platform);
    expect((await again('GET', '/v1/agent-access')).body.data.items[0].status).toBe('expired');
    expect(second.platform.store.getApiKey(keyId)?.revokedAt).not.toBeNull();
    expect((await again('GET', `/v1/agent-access/challenge?request_id=${id}`, undefined, bearer(pollToken))).status).toBe(401);
  });

  it('requires an API key for everything but the request and the poll', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    expect((await call('GET', '/v1/agent-access', undefined, PUBLIC)).status).toBe(401);
    expect((await call('POST', '/v1/agent-access/aar_x/approve', { user_code: 'x' }, PUBLIC)).status).toBe(401);
    expect((await call('POST', '/v1/agent-access/aar_x/deny', undefined, PUBLIC)).status).toBe(401);
    expect((await call('DELETE', '/v1/agent-access/aar_x', undefined, PUBLIC)).status).toBe(401);
    expect((await call('POST', '/v1/agent-access/aar_x/deny')).status).toBe(404);
  });

  it('answers 501 for the appendix', async () => {
    const { platform } = harness.open();
    const response = await api(platform)('GET', '/v1/agent-access/appendix/terms');
    expect(response.status).toBe(501);
    expect(response.body).toEqual({ error: { code: 501, message: 'The agent access appendix is not implemented on this platform.' } });
  });
});

describe('integrations', () => {
  it('registers, lists and deletes integrations without ever returning credentials', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const created = await call('POST', '/v1/integrations', {
      name: 'Team chat',
      type: 'chat',
      configuration: { channel: '#alerts' },
      credentials: { token: 'integration-token-value', signing: 'integration-signing-value' },
    });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ name: 'Team chat', type: 'chat', configuration: { channel: '#alerts' }, credential_keys: ['signing', 'token'] });
    const id = created.body.data.id as string;

    const list = await call('GET', '/v1/integrations');
    expect(list.body.data.count).toBe(1);
    expect(JSON.stringify([created.body, list.body])).not.toContain('integration-token-value');
    expect(JSON.stringify(platform.store.database.prepare('SELECT * FROM integrations').all())).not.toContain('integration-token-value');
    expect(await platform.resources.integrations.credentials(id)).toEqual({ token: 'integration-token-value', signing: 'integration-signing-value' });

    expect((await call('POST', '/v1/integrations', { name: 'Team chat', type: 'chat' })).status).toBe(409);
    expect((await call('POST', '/v1/integrations', { name: 'Bad', type: 'Not Valid' })).status).toBe(400);
    expect((await call('DELETE', `/v1/integrations/${id}`)).body).toEqual({ data: { status: 'success' } });
    expect((await call('DELETE', `/v1/integrations/${id}`)).status).toBe(404);
    expect((await call('GET', '/v1/integrations')).body.data).toEqual({ count: 0, items: [] });
    expect(await platform.resources.secrets.get(`integration:${id}:credentials`)).toBeNull();
  });
});

describe('billing', () => {
  it('reports local usage of the current month and no charges', async () => {
    const { platform } = harness.open({ maxConcurrentSessions: 4 });
    const call = api(platform);
    const empty = await call('GET', '/v1/billing');
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({
      plan: { name: 'local', price: 0 },
      usage: { sessions: 0, active_sessions: 0, browser_seconds: 0, proxy_bytes: 0 },
      limits: { max_concurrent_sessions: 4 },
      credits: { balance: 0, used: 0 },
      total_cost: 0,
    });
    const period = empty.body.data.billing_period;
    expect(Date.parse(period.start)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(period.end)).toBeGreaterThan(Date.now());

    const session = await platform.engine.create({});
    await platform.engine.create({});
    await platform.engine.terminate(session.id);
    expect((await call('GET', '/v1/billing')).body.data.usage).toMatchObject({ sessions: 2, active_sessions: 1 });

    const reader = harness.open({ apiKeys: [{ key: 'sessions-only', scopes: ['sessions:read'] }] });
    const denied = await api(reader.platform)('GET', '/v1/billing', undefined, { host: HOST, 'bonnie-api-key': 'sessions-only' });
    expect(denied.status).toBe(403);
  });
});

describe('route catalogue', () => {
  it('lists the resource routes in the OpenAPI document and keeps internal ones out', async () => {
    const { platform } = harness.open();
    const document = (await platform.app.inject({ method: 'GET', url: '/v1/openapi.json', headers: AUTH })).json() as {
      paths: Record<string, Record<string, unknown>>;
      'x-api-key-scopes': string[];
    };
    for (const [path, methods] of Object.entries({
      '/v1/webhooks': ['get', 'post'],
      '/v1/webhooks/{id}': ['get', 'patch', 'delete'],
      '/v1/webhooks/{id}/rotate-secret': ['post'],
      '/v1/webhooks/{id}/test': ['post'],
      '/v1/webhooks/{id}/events': ['get'],
      '/v1/events/{event_name}': ['post'],
      '/v1/events/{event_name}/wait': ['post'],
      '/v1/batch-sessions': ['get', 'post'],
      '/v1/batch-sessions/{batch_id}': ['get', 'patch', 'delete'],
      '/v1/batch-sessions/{batch_id}/retry': ['post'],
      '/v1/volumes': ['get', 'post'],
      '/v1/volumes/by-name/{name}': ['get'],
      '/v1/volumes/{volume_id}': ['get', 'delete'],
      '/v1/volumes/{volume_id}/files': ['get', 'post', 'delete'],
      '/v1/volumes/{volume_id}/files/upload-url': ['post'],
      '/v1/volumes/{volume_id}/files/stat': ['get'],
      '/v1/volumes/{volume_id}/files/download': ['get'],
      '/v1/volumes/{volume_id}/paths': ['get'],
      '/v1/volumes/{volume_id}/directories': ['post'],
      '/v1/sessions/{sessionId}/uploads': ['post'],
      '/v1/sessions/{session_id}/downloads': ['get'],
      '/v1/extensions': ['get', 'post'],
      '/v1/extensions/{id}': ['get', 'delete'],
      '/v1/certificates': ['get', 'post'],
      '/v1/certificates/{name}': ['delete'],
      '/v1/integrations': ['get', 'post'],
      '/v1/integrations/{integrationId}': ['delete'],
      '/v1/billing': ['get'],
      '/v1/agent-access': ['get', 'post'],
      '/v1/agent-access/challenge': ['get'],
      '/v1/agent-access/appendix/{appendixRef}': ['get'],
    })) {
      expect(Object.keys(document.paths[path] ?? {}).sort(), path).toEqual([...methods].sort());
    }
    expect(document.paths['/v1/volumes/{volume_id}/files/signed-download']).toBeUndefined();
    expect(document['x-api-key-scopes']).toEqual(expect.arrayContaining(['webhooks:write', 'volumes:read', 'agent_access:write', 'billing:read']));
  });
});
