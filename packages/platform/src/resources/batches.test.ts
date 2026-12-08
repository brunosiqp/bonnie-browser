import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Platform } from '../platform.js';
import { AUTH, createHarness, waitFor } from '../testing/harness.js';
import type { PlatformEvent } from './event-bus.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

function api(platform: Platform) {
  return async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const response = await platform.app.inject({ method, url, headers: AUTH, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.json() as Record<string, any> };
  };
}

async function settled(call: ReturnType<typeof api>, id: string): Promise<Record<string, any>> {
  return waitFor(async () => {
    const { body } = await call('GET', `/v1/batch-sessions/${id}`);
    return ['completed', 'failed', 'cancelled'].includes(body.data.status) ? (body.data as Record<string, any>) : null;
  });
}

describe('session batches', () => {
  it('starts every session of a batch and reports each one', async () => {
    const { platform, driver } = harness.open();
    const events: PlatformEvent[] = [];
    platform.events.subscribe((event) => events.push(event));
    const call = api(platform);

    const created = await call('POST', '/v1/batch-sessions', {
      count: 4,
      configuration: { session: { tags: ['batch'] }, browser: { headless: { active: true } } },
      metadata: { run: 'nightly' },
    });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ status: 'pending', total_requests: 4 });

    const detail = await settled(call, created.body.data.batch_id);
    expect(detail).toMatchObject({
      status: 'completed',
      total_requests: 4,
      completed_requests: 4,
      failed_requests: 0,
      pending_requests: 0,
      metadata: { run: 'nightly' },
      progress: { percentage: 100, current_phase: 'ready' },
    });
    expect(driver.launches).toHaveLength(4);
    expect(detail.sessions).toHaveLength(4);
    for (const session of detail.sessions) {
      expect(session.status).toBe('completed');
      expect(platform.engine.get(session.session_id)?.tags).toEqual(['batch']);
      expect(session.cdp_url).toMatch(/^ws:\/\/127\.0\.0\.1:4780\/cdp\?sessionId=/);
      expect(session.live_view_url).toContain(`/live/${session.session_id}?token=`);
    }
    expect(events.find((event) => event.type === 'batch.completed')?.data).toMatchObject({
      batch_id: created.body.data.batch_id,
      completed_requests: 4,
      failed_requests: 0,
    });

    const list = await call('GET', '/v1/batch-sessions?status=completed');
    expect(list.body.data.batches).toHaveLength(1);
    expect(list.body.data.pagination).toMatchObject({ current_page: 1, total_records: 1, has_next: false, has_prev: false });
    expect((await call('GET', '/v1/batch-sessions?status=failed')).body.data.batches).toEqual([]);
  });

  it('never starts more sessions at once than its concurrency', async () => {
    const { platform } = harness.open({ resources: { batches: { concurrency: 2 } } });
    let starting = 0;
    let peak = 0;
    platform.engine.addHooks({
      onLaunching: async () => {
        starting += 1;
        peak = Math.max(peak, starting);
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      onReady: () => {
        starting -= 1;
      },
    });
    const call = api(platform);
    const created = await call('POST', '/v1/batch-sessions', { count: 6 });
    await settled(call, created.body.data.batch_id);
    expect(peak).toBe(2);
  });

  it('waits for room when the platform is at its session limit', async () => {
    const { platform } = harness.open({ maxConcurrentSessions: 2, resources: { batches: { capacityRetryMs: 10 } } });
    const call = api(platform);
    const created = await call('POST', '/v1/batch-sessions', { count: 3 });
    const id = created.body.data.batch_id as string;
    const partial = await waitFor(async () => {
      const { body } = await call('GET', `/v1/batch-sessions/${id}`);
      return body.data.completed_requests === 2 ? body.data : null;
    });
    expect(partial).toMatchObject({ status: 'processing', pending_requests: 1 });
    expect(partial.progress.current_phase).toBe('queued');

    await platform.engine.terminate(partial.sessions[0].session_id);
    expect(await settled(call, id)).toMatchObject({ status: 'completed', completed_requests: 3 });
  });

  it('records failures, fails the batch when nothing started and retries on request', async () => {
    const { platform, driver } = harness.open();
    const events: PlatformEvent[] = [];
    platform.events.subscribe((event) => events.push(event));
    const call = api(platform);
    driver.failLaunches = 2;
    const created = await call('POST', '/v1/batch-sessions', { count: 2 });
    const id = created.body.data.batch_id as string;

    const failed = await settled(call, id);
    expect(failed).toMatchObject({ status: 'failed', failed_requests: 2, error: 'No session of the batch could be started.' });
    expect(failed.sessions[0].error).toMatch(/refused to start/);
    expect(failed.sessions[0].cdp_url).toBeUndefined();
    expect(events.some((event) => event.type === 'batch.failed')).toBe(true);

    const retried = await call('POST', `/v1/batch-sessions/${id}/retry`, {});
    expect(retried.body.data).toMatchObject({ status: 'processing', retried_sessions: 2 });
    expect(await settled(call, id)).toMatchObject({ status: 'completed', completed_requests: 2, failed_requests: 0 });
    expect((await call('POST', `/v1/batch-sessions/${id}/retry`, {})).status).toBe(400);
  });

  it('uses the extra attempts granted by max_retries', async () => {
    const { platform, driver } = harness.open();
    const call = api(platform);
    driver.failLaunches = 1;
    const created = await call('POST', '/v1/batch-sessions', { count: 1 });
    const id = created.body.data.batch_id as string;
    await settled(call, id);

    driver.failLaunches = 1;
    await call('POST', `/v1/batch-sessions/${id}/retry`, { max_retries: 2 });
    const detail = await settled(call, id);
    expect(detail).toMatchObject({ status: 'completed', completed_requests: 1 });
    expect(detail.sessions[0].retry_count).toBe(1);
  });

  it('cancels what has not started and deletes a batch with its sessions', async () => {
    const { platform } = harness.open({ maxConcurrentSessions: 1, resources: { batches: { capacityRetryMs: 10 } } });
    const call = api(platform);
    const created = await call('POST', '/v1/batch-sessions', { count: 3 });
    const id = created.body.data.batch_id as string;
    await waitFor(async () => (await call('GET', `/v1/batch-sessions/${id}`)).body.data.completed_requests === 1);

    const cancelled = await call('PATCH', `/v1/batch-sessions/${id}`, { status: 'cancelled' });
    expect(cancelled.body.data).toMatchObject({ status: 'cancelled', cancelled_sessions: 2 });
    const detail = (await call('GET', `/v1/batch-sessions/${id}`)).body.data;
    expect(detail).toMatchObject({ status: 'cancelled', completed_requests: 1, cancelled_requests: 2 });
    expect((await call('PATCH', `/v1/batch-sessions/${id}`, { status: 'cancelled' })).status).toBe(409);
    expect(platform.engine.list()).toHaveLength(1);

    const removed = await call('DELETE', `/v1/batch-sessions/${id}`);
    expect(removed.body.data).toMatchObject({ deleted_sessions: 1, failed_deletions: 0 });
    expect(platform.engine.list()).toHaveLength(0);
    expect((await call('GET', `/v1/batch-sessions/${id}`)).status).toBe(404);
  });

  it('validates the request', async () => {
    const { platform } = harness.open({ resources: { batches: { maxCount: 5 } } });
    const call = api(platform);
    expect((await call('POST', '/v1/batch-sessions', { count: 0 })).status).toBe(400);
    expect((await call('POST', '/v1/batch-sessions', { count: 6 })).status).toBe(400);
    expect((await call('POST', '/v1/batch-sessions', {})).status).toBe(400);
    const scoped = await call('POST', '/v1/batch-sessions', { count: 1, configuration: { session: { scoped_access: { active: true } } } });
    expect(scoped.status).toBe(400);
    expect((await call('PATCH', '/v1/batch-sessions/unknown', { status: 'cancelled' })).status).toBe(404);
    expect((await call('PATCH', '/v1/batch-sessions/unknown', { status: 'completed' })).status).toBe(400);
  });

  it('keeps the proxy password out of the database', async () => {
    const { platform } = harness.open();
    const call = api(platform);
    const created = await call('POST', '/v1/batch-sessions', {
      count: 1,
      configuration: { session: { proxy: { type: 'custom', server: 'http://127.0.0.1:3128', username: 'user', password: 'batch-proxy-pass' } } },
    });
    await settled(call, created.body.data.batch_id);
    const rows = platform.store.database.prepare('SELECT config FROM batch_sessions').all();
    expect(JSON.stringify(rows)).not.toContain('batch-proxy-pass');
  });
});
