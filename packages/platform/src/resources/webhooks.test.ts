import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { AUTH, createHarness, startReceiver, waitFor, type ReceivedRequest, type Receiver } from '../testing/harness.js';
import { EventBus } from './event-bus.js';
import {
  WEBHOOK_SIGNATURE_HEADER,
  WebhookReplayGuard,
  isValidSubscription,
  signWebhookBody,
  subscriptionMatches,
  verifyWebhookSignature,
} from './webhooks.js';

const harness = createHarness();
const receivers: Receiver[] = [];

afterEach(async () => {
  await harness.closeAll();
  for (const receiver of receivers.splice(0)) await receiver.close();
});
afterAll(() => harness.cleanup());

async function receiver(respond?: Parameters<typeof startReceiver>[0]): Promise<Receiver> {
  const started = await startReceiver(respond);
  receivers.push(started);
  return started;
}

function api(platform: Platform) {
  return async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const response = await platform.app.inject({ method, url, headers: AUTH, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.json() as Record<string, any> };
  };
}

const signature = (request: ReceivedRequest): string => String(request.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()]);

describe('webhook signatures', () => {
  it('signs as t=<unix>,v1=<hex> and verifies with the same secret only', () => {
    const header = signWebhookBody(['first-secret'], '{"a":1}', 1_700_000_000);
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature('first-secret', '{"a":1}', header, { now: 1_700_000_010 })).toBe(true);
    expect(verifyWebhookSignature('other-secret', '{"a":1}', header, { now: 1_700_000_010 })).toBe(false);
    expect(verifyWebhookSignature('first-secret', '{"a":2}', header, { now: 1_700_000_010 })).toBe(false);
  });

  it('rejects a signature whose timestamp is outside the tolerance', () => {
    const header = signWebhookBody(['first-secret'], 'body', 1_700_000_000);
    expect(verifyWebhookSignature('first-secret', 'body', header, { now: 1_700_000_000 + 3600 })).toBe(false);
  });

  it('carries one signature per secret during a rotation', () => {
    const header = signWebhookBody(['new-secret', 'old-secret'], 'body', 1_700_000_000);
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature('new-secret', 'body', header, { now: 1_700_000_000 })).toBe(true);
    expect(verifyWebhookSignature('old-secret', 'body', header, { now: 1_700_000_000 })).toBe(true);
  });

  it('lets a receiver refuse a replayed event id', () => {
    let now = 1000;
    const guard = new WebhookReplayGuard(5000, () => now);
    expect(guard.accept('evt_1')).toBe(true);
    expect(guard.accept('evt_1')).toBe(false);
    now += 6000;
    expect(guard.accept('evt_1')).toBe(true);
  });
});

describe('subscriptions', () => {
  it('matches exact types, groups and the wildcard', () => {
    expect(subscriptionMatches(['session.ready'], 'session.ready')).toBe(true);
    expect(subscriptionMatches(['session.*'], 'session.terminated')).toBe(true);
    expect(subscriptionMatches(['session.*'], 'sessions.terminated')).toBe(false);
    expect(subscriptionMatches(['task.*'], 'session.ready')).toBe(false);
    expect(subscriptionMatches(['*'], 'task.completed')).toBe(true);
    expect(isValidSubscription('task.*')).toBe(true);
    expect(isValidSubscription('Task Completed')).toBe(false);
  });
});

describe('webhook API', () => {
  it('refuses loopback and private targets unless they are allowed', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    for (const url of ['http://127.0.0.1:9/hook', 'https://127.0.0.1/hook', 'https://192.168.1.20/hook', 'https://169.254.169.254/x', 'https://localhost/hook']) {
      const response = await call('POST', '/v1/webhooks', { url, subscribed_events: ['session.*'] });
      expect(response.status, url).toBe(400);
      expect(response.body.error.message).toMatch(/Invalid webhook URL/);
    }
    expect((await call('GET', '/v1/webhooks')).body.webhooks).toEqual([]);
  });

  it('accepts a loopback target that is on the explicit allow list, and nothing else', async () => {
    const target = await receiver();
    const { platform } = harness.open({ resources: { webhooks: { allowedTargets: [`127.0.0.1:${target.port}`] } } });
    const call = api(platform);
    expect((await call('POST', '/v1/webhooks', { url: `${target.url}/in`, subscribed_events: ['*'] })).status).toBe(201);
    expect((await call('POST', '/v1/webhooks', { url: 'http://127.0.0.1:1/in', subscribed_events: ['*'] })).status).toBe(400);
  });

  it('creates, reads, updates, lists and deletes a webhook', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const created = await call('POST', '/v1/webhooks', {
      url: 'https://hooks.example.com/in',
      description: 'Main',
      subscribed_events: ['session.*', 'task.completed', 'session.*'],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      url: 'https://hooks.example.com/in',
      description: 'Main',
      subscribed_events: ['session.*', 'task.completed'],
      enabled: true,
    });
    expect(created.body.secret).toMatch(/^[0-9a-f]{64}$/);
    const id = created.body.id as string;

    const read = await call('GET', `/v1/webhooks/${id}`);
    expect(read.status).toBe(200);
    expect(read.body.secret).toBeUndefined();

    const updated = await call('PATCH', `/v1/webhooks/${id}`, { enabled: false, description: null, subscribed_events: ['*'] });
    expect(updated.body).toMatchObject({ enabled: false, description: null, subscribed_events: ['*'] });
    expect((await call('PATCH', `/v1/webhooks/${id}`, { url: 'https://10.0.0.1/in' })).status).toBe(400);
    expect((await call('PATCH', `/v1/webhooks/${id}`, { subscribed_events: ['Not Valid'] })).status).toBe(400);

    expect((await call('GET', '/v1/webhooks')).body.webhooks).toHaveLength(1);
    expect((await call('DELETE', `/v1/webhooks/${id}`)).body).toEqual({ ok: true });
    expect((await call('GET', `/v1/webhooks/${id}`)).status).toBe(404);
    expect((await call('GET', '/v1/webhooks')).body.webhooks).toEqual([]);
    expect((await call('DELETE', `/v1/webhooks/${id}`)).status).toBe(404);
  });

  it('requires the webhook scopes', async () => {
    const { platform } = harness.open({ apiKeys: ['test-key', { key: 'reader', scopes: ['webhooks:read'] }] });
    const headers = { host: AUTH.host, 'bonnie-api-key': 'reader' };
    const list = await platform.app.inject({ method: 'GET', url: '/v1/webhooks', headers });
    expect(list.statusCode).toBe(200);
    const create = await platform.app.inject({
      method: 'POST',
      url: '/v1/webhooks',
      headers,
      payload: { url: 'https://hooks.example.com/in', subscribed_events: ['*'] },
    });
    expect(create.statusCode).toBe(403);
    expect((await platform.app.inject({ method: 'GET', url: '/v1/webhooks', headers: { host: AUTH.host } })).statusCode).toBe(401);
  });
});

describe('webhook delivery', () => {
  const local = (extra: Record<string, unknown> = {}) => ({
    resources: { webhooks: { allowPrivateTargets: true, retryDelaysMs: [15, 15, 15], timeoutMs: 1000, ...extra } },
  });

  it('delivers session events, signed, to subscribed webhooks only', async () => {
    const sessions = await receiver();
    const tasks = await receiver();
    const { platform } = harness.open(local());
    const call = api(platform);
    const created = await call('POST', '/v1/webhooks', { url: `${sessions.url}/in`, subscribed_events: ['session.*'] });
    await call('POST', '/v1/webhooks', { url: `${tasks.url}/in`, subscribed_events: ['task.*'] });

    const session = await platform.engine.create({});
    await waitFor(() => sessions.requests.length >= 2, 5000, 'session events');
    await platform.engine.terminate(session.id);
    await waitFor(() => sessions.requests.some((request) => request.headers['bonnie-event-type'] === 'session.terminated'));

    const types = sessions.requests.map((request) => request.headers['bonnie-event-type']);
    expect(types).toEqual(expect.arrayContaining(['session.created', 'session.ready', 'session.terminated']));
    for (const request of sessions.requests) {
      expect(request.method).toBe('POST');
      expect(signature(request)).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      expect(verifyWebhookSignature(created.body.secret, request.body, signature(request))).toBe(true);
      expect(verifyWebhookSignature('wrong', request.body, signature(request))).toBe(false);
      const envelope = JSON.parse(request.body) as { id: string; type: string; data: { session_id: string } };
      expect(envelope.id).toBe(request.headers['bonnie-event-id']);
      expect(envelope.data.session_id).toBe(session.id);
    }

    // Task events come from another module through the shared bus.
    platform.events.publish('task.completed', { task_id: 'task-1' });
    await waitFor(() => tasks.requests.length === 1);
    expect(JSON.parse(tasks.requests[0]?.body ?? '{}')).toMatchObject({ type: 'task.completed', data: { task_id: 'task-1' } });
    expect(sessions.requests.some((request) => request.headers['bonnie-event-type'] === 'task.completed')).toBe(false);
  });

  it('retries with backoff, keeps the event id and records the outcome', async () => {
    const target = await receiver((_request, index) => ({ status: index < 2 ? 503 : 204 }));
    const { platform } = harness.open(local({ retryDelaysMs: [40, 80] }));
    const call = api(platform);
    const { body: webhook } = await call('POST', '/v1/webhooks', { url: `${target.url}/in`, subscribed_events: ['task.*'] });

    const started = Date.now();
    const event = platform.events.publish('task.failed', { task_id: 'task-9', error: 'boom' });
    await waitFor(() => target.requests.length === 3, 5000, 'three attempts');
    expect(Date.now() - started).toBeGreaterThanOrEqual(110);
    expect(target.requests.map((request) => request.headers['bonnie-delivery-attempt'])).toEqual(['1', '2', '3']);
    expect(new Set(target.requests.map((request) => request.headers['bonnie-event-id']))).toEqual(new Set([event.id]));

    const history = await waitFor(async () => {
      const response = await call('GET', `/v1/webhooks/${webhook.id}/events?include_payload=true`);
      return response.body.events[0]?.status === 'succeeded' ? response.body : null;
    });
    expect(history.pagination).toEqual({ limit: 25, offset: 0, total: 1 });
    expect(history.events[0]).toMatchObject({
      external_event_id: event.id,
      event_type: 'task.failed',
      status: 'succeeded',
      attempt: 3,
      response_status: 204,
      error_message: null,
      payload: { task_id: 'task-9', error: 'boom' },
    });
  });

  it('gives up after the last attempt and marks the delivery dead', async () => {
    const target = await receiver(() => ({ status: 500 }));
    const { platform } = harness.open(local({ retryDelaysMs: [10, 10] }));
    const call = api(platform);
    const { body: webhook } = await call('POST', '/v1/webhooks', { url: `${target.url}/in`, subscribed_events: ['*'] });
    platform.events.publish('task.cancelled', { task_id: 'task-2' });

    const dead = await waitFor(async () => {
      const response = await call('GET', `/v1/webhooks/${webhook.id}/events?status=dead`);
      return response.body.events[0] ?? null;
    });
    expect(dead).toMatchObject({ status: 'dead', attempt: 3, response_status: 500, error_message: 'The endpoint answered HTTP 500.' });
    expect(dead.payload).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(target.requests).toHaveLength(3);
    expect((await call('GET', `/v1/webhooks/${webhook.id}/events?status=succeeded`)).body.events).toEqual([]);
  });

  it('records a connection failure and does not retry a refused redirect', async () => {
    const hidden = await receiver();
    const redirector = await receiver(() => ({ status: 307, headers: { Location: `${hidden.url}/internal` } }));
    const { platform } = harness.open({
      resources: { webhooks: { allowedTargets: [`127.0.0.1:${redirector.port}`], retryDelaysMs: [10, 10] } },
    });
    const call = api(platform);
    const { body: webhook } = await call('POST', '/v1/webhooks', { url: `${redirector.url}/in`, subscribed_events: ['*'] });
    platform.events.publish('task.completed', { task_id: 'task-3' });
    const dead = await waitFor(async () => (await call('GET', `/v1/webhooks/${webhook.id}/events?status=dead`)).body.events[0] ?? null);
    expect(dead.attempt).toBe(1);
    expect(dead.error_message).toMatch(/Redirect refused/);
    expect(hidden.requests).toHaveLength(0);
    expect(redirector.requests).toHaveLength(1);
  });

  it('skips disabled webhooks and sends test events on request', async () => {
    const target = await receiver();
    const { platform } = harness.open(local());
    const call = api(platform);
    const { body: webhook } = await call('POST', '/v1/webhooks', { url: `${target.url}/in`, subscribed_events: ['batch.*'] });

    const test = await call('POST', `/v1/webhooks/${webhook.id}/test`, { event_type: 'session.ready' });
    expect(test.status).toBe(202);
    expect(test.body.event_type).toBe('session.ready');
    await waitFor(() => target.requests.length === 1);
    expect(JSON.parse(target.requests[0]?.body ?? '{}')).toMatchObject({ id: test.body.external_event_id, data: { test: true } });
    expect((await call('POST', `/v1/webhooks/${webhook.id}/test`, { event_type: 'Bad Type' })).status).toBe(400);

    await call('PATCH', `/v1/webhooks/${webhook.id}`, { enabled: false });
    platform.events.publish('batch.completed', { batch_id: 'b1' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(target.requests).toHaveLength(1);
  });

  it('signs with both secrets after a rotation', async () => {
    const target = await receiver();
    const { platform } = harness.open(local());
    const call = api(platform);
    const { body: webhook } = await call('POST', '/v1/webhooks', { url: `${target.url}/in`, subscribed_events: ['*'] });
    const rotated = await call('POST', `/v1/webhooks/${webhook.id}/rotate-secret`);
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).not.toBe(webhook.secret);

    platform.events.publish('task.completed', { task_id: 'task-4' });
    await waitFor(() => target.requests.length === 1);
    const request = target.requests[0] as ReceivedRequest;
    expect(signature(request)).toMatch(/^t=\d+,v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(rotated.body.secret, request.body, signature(request))).toBe(true);
    expect(verifyWebhookSignature(webhook.secret, request.body, signature(request))).toBe(true);
  });

  it('never stores a signing secret in the database', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const { body: webhook } = await call('POST', '/v1/webhooks', { url: 'https://hooks.example.com/in', subscribed_events: ['*'] });
    const rows = platform.store.database.prepare('SELECT * FROM webhooks').all();
    expect(JSON.stringify(rows)).not.toContain(webhook.secret);
  });
});

describe('event coordination', () => {
  it('wakes a waiter with the signalled data', async () => {
    const { platform } = harness.open();
    const waiting = platform.app.inject({ method: 'POST', url: '/v1/events/login.code/wait', headers: AUTH, payload: { timeoutMs: 3000 } });
    await waitFor(() => platform.events.waiting('login.code') === 1);
    const signal = await platform.app.inject({ method: 'POST', url: '/v1/events/login.code', headers: AUTH, payload: { data: { code: '123456' } } });
    expect(signal.json()).toEqual({ data: { status: 'success' } });
    const response = await waiting;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ data: { code: '123456' } });
  });

  it('answers 408 when nothing is signalled in time', async () => {
    const { platform } = harness.open();
    const response = await platform.app.inject({ method: 'POST', url: '/v1/events/never/wait', headers: AUTH, payload: { timeoutMs: 30 } });
    expect(response.statusCode).toBe(408);
    expect(response.json().error.code).toBe(408);
  });

  it('keeps a signal briefly for a waiter that arrives a moment later', async () => {
    const { platform } = harness.open();
    await platform.app.inject({ method: 'POST', url: '/v1/events/early', headers: AUTH, payload: { data: { ok: true } } });
    const response = await platform.app.inject({ method: 'POST', url: '/v1/events/early/wait', headers: AUTH, payload: { timeoutMs: 50 } });
    expect(response.json()).toEqual({ data: { ok: true } });
  });

  it('rejects malformed names and bodies', async () => {
    const { platform } = harness.open();
    const bad = await platform.app.inject({ method: 'POST', url: '/v1/events/bad%20name', headers: AUTH, payload: { data: {} } });
    expect(bad.statusCode).toBe(400);
    const missing = await platform.app.inject({ method: 'POST', url: '/v1/events/ok', headers: AUTH, payload: {} });
    expect(missing.statusCode).toBe(400);
  });

  it('releases waiters when the platform stops', async () => {
    const { platform } = harness.open();
    const waiting = platform.app.inject({ method: 'POST', url: '/v1/events/shutdown/wait', headers: AUTH, payload: { timeoutMs: 60_000 } });
    await waitFor(() => platform.events.waiting('shutdown') === 1);
    await platform.stop();
    expect((await waiting).statusCode).toBe(408);
  });
});

describe('EventBus', () => {
  it('describes events in a sentence and isolates faulty listeners', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('listener failure');
    });
    bus.subscribe((event) => seen.push(event.text));
    const event = bus.publish('session.terminated', { session_id: 'abc', reason: 'idle_timeout' });
    expect(event.id).toMatch(/^evt_[0-9a-f]{24}$/);
    expect(seen).toEqual(['Session abc: terminated (idle_timeout).']);
    expect(() => bus.publish('Not Valid')).toThrow(/Invalid event type/);
  });
});
