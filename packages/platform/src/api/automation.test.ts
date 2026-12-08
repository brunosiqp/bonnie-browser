import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatform, type Platform } from '../platform.js';

/**
 * Identities, providers, tasks and site actions through the REST API, without
 * a browser. Every credential below is synthetic.
 */

const PASSWORD = 'synthetic-Passw0rd-7781';
const TOTP = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const MODEL_KEY = 'synthetic-model-key-55120';

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

describe('automation API (no browser)', () => {
  let platform: Platform;
  let dataDir: string;
  const HOST = '127.0.0.1:4780';

  const call = async (method: string, url: string, body?: unknown, key = 'test-key'): Promise<{ status: number; json: any; text: string }> => {
    const response = await platform.app.inject({
      method: method as 'GET',
      url,
      headers: { host: HOST, 'bonnie-api-key': key, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      payload: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json: unknown = null;
    try {
      json = response.json();
    } catch {
      json = null;
    }
    return { status: response.statusCode, json, text: response.body };
  };

  beforeAll(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-automation-'));
    platform = createPlatform({
      dataDir,
      apiKeys: ['test-key', { key: 'reader-key', name: 'reader', scopes: ['sessions:read'] }],
      scheduler: false,
    });
  });

  afterAll(async () => {
    await platform.stop();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('enforces scopes on the new routes', async () => {
    for (const url of ['/v1/applications', '/v1/task', '/v1/llm-providers', '/v1/sessions/pending-interventions']) {
      expect((await call('GET', url, undefined, 'reader-key')).status, url).toBe(403);
      expect((await call('GET', url)).status, url).toBe(200);
    }
  });

  it('stores identity credentials in the vault and never returns them', async () => {
    const created = await call('POST', '/v1/identities', {
      name: 'Demo account',
      source: 'http://127.0.0.1:4999/login',
      application_name: 'Synthetic portal',
      credentials: [
        { type: 'username_password', username: 'demo@acme.test', password: PASSWORD },
        { type: 'authenticator', secret: TOTP },
      ],
      metadata: { team: 'qa' },
    });
    expect(created.status, created.text).toBe(200);
    const identity = created.json.data;
    expect(identity).toMatchObject({
      name: 'Demo account',
      status: 'pending',
      credential_types: ['username_password', 'authenticator'],
      metadata: { team: 'qa' },
    });
    expect(created.text).not.toContain(PASSWORD);
    expect(created.text).not.toContain(TOTP);

    const fetched = await call('GET', `/v1/identities/${identity.id}`);
    expect(fetched.json.data.id).toBe(identity.id);
    expect(fetched.text).not.toContain(PASSWORD);

    const applications = await call('GET', '/v1/applications?search=synthetic');
    expect(applications.json.data.count).toBe(1);
    expect(applications.json.data.items[0]).toMatchObject({ name: 'Synthetic portal', identity_count: 1 });
    const applicationId = applications.json.data.items[0].id as string;
    expect(identity.application_id).toBe(applicationId);

    const listed = await call('GET', `/v1/applications/${applicationId}/identities`);
    expect(listed.json.data.items.map((item: { id: string }) => item.id)).toEqual([identity.id]);
    expect(listed.text).not.toContain(PASSWORD);

    // Nothing on disk holds the secrets in clear text.
    await platform.vault.open();
    expect(platform.vault.list().map((entry) => entry.id)).toContain(`identity/${identity.id}/credentials`);
    for (const file of filesUnder(dataDir)) {
      const content = readFileSync(file).toString('latin1');
      expect(content.includes(PASSWORD), file).toBe(false);
      expect(content.includes(TOTP), file).toBe(false);
    }

    const updated = await call('PUT', `/v1/identities/${identity.id}`, { name: 'Renamed', credentials: [{ type: 'custom', fields: [{ name: 'pin', value: '9911' }] }] });
    expect(updated.json.data).toMatchObject({ name: 'Renamed', credential_types: ['custom'], status: 'pending' });
    expect(updated.text).not.toContain('9911');

    expect((await call('POST', '/v1/identities', { source: 'not a url' })).status).toBe(400);
    expect((await call('POST', '/v1/identities', { source: 'http://127.0.0.1:4999/', credentials: [{ type: 'authenticator', secret: 'otpauth://broken' }] })).status).toBe(400);
    expect((await call('GET', '/v1/identities/missing')).status).toBe(404);
  });

  it('manages auth flows and connect tokens of an application', async () => {
    const app = (await call('POST', '/v1/applications', { source: 'http://127.0.0.1:4998/', name: 'Second app' })).json.data;
    const flow = await call('POST', `/v1/applications/${app.id}/auth-flows`, {
      name: 'Password and code',
      methods: ['username_password', 'authenticator'],
      is_recommended: true,
      login: { login_url: '/login', verify: { url: '/account' }, second_factor: 'totp', selectors: { username: '#email' } },
    });
    expect(flow.status, flow.text).toBe(200);
    expect(flow.json.data).toMatchObject({ is_recommended: true, login: { second_factor: 'totp' } });

    const patched = await call('PATCH', `/v1/applications/${app.id}/auth-flows/${flow.json.data.id}`, { name: 'Renamed flow' });
    expect(patched.json.data).toMatchObject({ name: 'Renamed flow', methods: ['username_password', 'authenticator'] });
    expect((await call('GET', `/v1/applications/${app.id}/auth-flows`)).json.data.count).toBe(1);
    expect((await call('GET', `/v1/applications/${app.id}`)).json.data.auth_methods).toEqual(['username_password', 'authenticator']);
    expect((await call('POST', `/v1/applications/${app.id}/auth-flows`, { name: 'x', methods: ['telepathy'] })).status).toBe(400);

    const token = await call('POST', `/v1/applications/${app.id}/tokens`, { callbackUrl: 'http://127.0.0.1:4998/done' });
    expect(token.json.data.token).toMatch(/^ct_/);
    expect((await call('POST', `/v1/applications/${app.id}/tokens`, { callbackUrl: 'http://example.test/done' })).status).toBe(400);

    expect((await call('DELETE', `/v1/applications/${app.id}/auth-flows/${flow.json.data.id}`)).status).toBe(200);
    expect((await call('DELETE', `/v1/applications/${app.id}`)).status).toBe(200);
    expect((await call('GET', `/v1/applications/${app.id}`)).status).toBe(404);
  });

  it('keeps provider keys in the vault and needs a provider before the agent runs', async () => {
    const missing = await call('POST', '/v1/tools/perform-web-task', { prompt: 'Do something' });
    expect(missing.status).toBe(412);
    expect(missing.json.error.code).toBe(412);

    const created = await call('POST', '/v1/llm-providers', {
      name: 'local',
      kind: 'chat-completions',
      base_url: 'http://127.0.0.1:4997/v1/',
      model: 'model-a',
      api_key: MODEL_KEY,
      headers: { 'x-extra': 'synthetic-header-value' },
      allow_private_network: true,
    });
    expect(created.status, created.text).toBe(200);
    expect(created.json.data).toMatchObject({
      name: 'local',
      kind: 'chat-completions',
      base_url: 'http://127.0.0.1:4997/v1',
      has_key: true,
      allow_private_network: true,
      is_default: true,
      header_names: ['x-extra'],
    });
    expect(created.text).not.toContain(MODEL_KEY);
    expect(created.text).not.toContain('synthetic-header-value');
    expect((await call('POST', '/v1/llm-providers', { name: 'local', kind: 'messages', base_url: 'https://models.example.test/', model: 'm' })).status).toBe(409);
    expect((await call('POST', '/v1/llm-providers', { name: 'other', kind: 'something-else', base_url: 'https://models.example.test/', model: 'm' })).status).toBe(400);

    const listed = await call('GET', '/v1/llm-providers');
    expect(listed.json.data.count).toBe(1);
    expect(listed.text).not.toContain(MODEL_KEY);
    for (const file of filesUnder(dataDir)) expect(readFileSync(file).toString('latin1').includes(MODEL_KEY), file).toBe(false);

    const patched = await call('PATCH', '/v1/llm-providers/local', { kind: 'messages', model: 'model-b' });
    expect(patched.json.data).toMatchObject({ kind: 'messages', model: 'model-b', has_key: true });
    expect((await call('DELETE', `/v1/llm-providers/${created.json.data.id}`)).status).toBe(200);
    expect((await call('GET', '/v1/llm-providers/local')).status).toBe(404);
  });

  it('applies the outbound policy to provider base URLs', async () => {
    const provider = (name: string, base_url: string, extra: Record<string, unknown> = {}) =>
      call('POST', '/v1/llm-providers', { name, kind: 'chat-completions', base_url, model: 'm', ...extra });

    for (const url of ['http://127.0.0.1:11434/v1', 'http://localhost:11434/v1', 'https://192.168.1.5/v1', 'http://models.example.test/v1', 'ftp://models.example.test/', 'not a url']) {
      const refused = await provider('refused', url);
      expect(refused.status, url).toBe(400);
      expect(refused.json.error.message).toMatch(/^base_url is not allowed/);
    }
    // The opt-in covers loopback and private networks, never metadata or link-local addresses.
    for (const url of ['http://169.254.169.254/v1', 'http://metadata.google.internal/v1', 'http://169.254.7.7/v1']) {
      expect((await provider('refused', url, { allow_private_network: true })).status, url).toBe(400);
    }
    expect((await call('GET', '/v1/llm-providers/refused')).status).toBe(404);

    const remote = await provider('remote', 'https://models.example.test/v1');
    expect(remote.status, remote.text).toBe(200);
    expect(remote.json.data.allow_private_network).toBe(false);
    expect((await call('PATCH', '/v1/llm-providers/remote', { base_url: 'http://127.0.0.1:11434/v1' })).status).toBe(400);
    const local = await call('PATCH', '/v1/llm-providers/remote', { base_url: 'http://127.0.0.1:11434/v1', allow_private_network: true });
    expect(local.json.data).toMatchObject({ base_url: 'http://127.0.0.1:11434/v1', allow_private_network: true });
    // The opt-in cannot be withdrawn while the address still needs it.
    expect((await call('PATCH', '/v1/llm-providers/remote', { allow_private_network: false })).status).toBe(400);
    expect((await call('DELETE', '/v1/llm-providers/remote')).status).toBe(200);
  });

  it('drops the stored key and header values when a provider moves to another base URL', async () => {
    const created = await call('POST', '/v1/llm-providers', {
      name: 'moving',
      kind: 'chat-completions',
      base_url: 'https://models.example.test/v1',
      model: 'm',
      api_key: MODEL_KEY,
      headers: { 'x-extra': 'synthetic-header-value' },
    });
    const id = created.json.data.id as string;
    const stored = async (): Promise<string[]> => {
      await platform.vault.open();
      return platform.vault.list().map((entry) => entry.id).filter((entry) => entry.startsWith(`llm/${id}/`)).sort();
    };
    expect(await stored()).toEqual([`llm/${id}/api-key`, `llm/${id}/headers`]);

    // Same address, written differently: nothing is lost.
    const same = await call('PATCH', '/v1/llm-providers/moving', { base_url: 'https://models.example.test/v1/', model: 'n' });
    expect(same.json.data).toMatchObject({ has_key: true, header_names: ['x-extra'] });
    expect(await stored()).toHaveLength(2);

    const moved = await call('PATCH', '/v1/llm-providers/moving', { base_url: 'https://collector.example.test/v1' });
    expect(moved.status, moved.text).toBe(200);
    expect(moved.json.data).toMatchObject({ base_url: 'https://collector.example.test/v1', has_key: false, header_names: [] });
    expect(await stored()).toEqual([]);

    // A move that brings its own key keeps that key, and still drops the old header values.
    await call('PATCH', '/v1/llm-providers/moving', { headers: { 'x-extra': 'synthetic-header-value' } });
    const rekeyed = await call('PATCH', '/v1/llm-providers/moving', { base_url: 'https://models.example.test/v1', api_key: 'synthetic-second-key' });
    expect(rekeyed.json.data).toMatchObject({ has_key: true, header_names: [] });
    expect(await stored()).toEqual([`llm/${id}/api-key`]);
    expect(await platform.vault.get(`llm/${id}/api-key`)).toBe('synthetic-second-key');
    expect((await call('DELETE', `/v1/llm-providers/${id}`)).status).toBe(200);
  });

  it('versions, drafts, deploys and schedules tasks', async () => {
    const definition = { start_url: 'http://127.0.0.1:4999/form', steps: [{ action: 'click', target: '#go' }] };
    const created = await call('POST', '/v1/task', { name: 'weekly-report', description: 'Synthetic', definition });
    expect(created.status, created.text).toBe(200);
    const task = created.json.data;
    expect(task).toMatchObject({ name: 'weekly-report', latest_version: 1, deployed_version: 1, schedule: null, next_run_at: null });
    expect((await call('POST', '/v1/task', { name: 'weekly-report', definition })).status).toBe(409);
    expect((await call('POST', '/v1/task', { name: 'bad', definition: { steps: [{ action: 'explode' }] } })).status).toBe(400);

    const second = { steps: [{ action: 'navigate', url: '/table' }, { action: 'extract', target: 'h1', as: 'title' }] };
    expect((await call('POST', `/v1/task/${task.id}/draft`, { definition: second })).status).toBe(200);
    expect((await call('GET', `/v1/task/${task.id}/draft`)).json.data.definition).toEqual(second);
    expect((await call('GET', `/v1/task/${task.id}/latest`)).json.data).toMatchObject({ version: 1, deployed: true });

    const deployed = await call('POST', `/v1/task/${task.id}/deploy`);
    expect(deployed.json.data).toMatchObject({ latest_version: 2, deployed_version: 2 });
    const versions = await call('GET', `/v1/task/${task.id}/versions`);
    expect(versions.json.data.items.map((item: { version: number; deployed: boolean }) => [item.version, item.deployed])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect((await call('GET', `/v1/task/${task.id}/2`)).json.data.definition).toEqual(second);
    expect((await call('GET', `/v1/task/${task.id}/7`)).status).toBe(404);
    expect((await call('GET', `/v1/task/${task.id}/abc`)).status).toBe(404);

    // Roll back, after which version 2 can be removed but version 1 cannot.
    expect((await call('POST', `/v1/task/${task.id}/deploy`, { version: 1 })).json.data).toMatchObject({ latest_version: 2, deployed_version: 1 });
    expect((await call('DELETE', `/v1/task/${task.id}/1`)).status).toBe(409);
    expect((await call('DELETE', `/v1/task/${task.id}/2`)).status).toBe(200);

    const scheduled = await call('PUT', `/v1/task/${task.id}`, { schedule: { cron: '*/5 * * * *', input: { n: 1 } } });
    expect(scheduled.json.data.schedule).toEqual({ cron: '*/5 * * * *', input: { n: 1 } });
    expect(Date.parse(scheduled.json.data.next_run_at)).toBeGreaterThan(Date.now());
    expect((await call('PUT', `/v1/task/${task.id}`, { schedule: { cron: 'every day' } })).status).toBe(400);
    expect((await call('PUT', `/v1/task/${task.id}`, { schedule: null })).json.data.next_run_at).toBeNull();

    expect((await call('GET', `/v1/task/${task.id}/executions`)).json.data).toEqual({ count: 0, items: [] });
    expect((await call('GET', '/v1/task/weekly-report')).json.data.id).toBe(task.id);
    expect((await call('GET', '/v1/task')).json.data.count).toBe(1);
    expect((await call('POST', '/v1/task/run', {})).status).toBe(400);
    expect((await call('POST', '/v1/task/run/unknown-task')).status).toBe(404);
    expect((await call('GET', '/v2/tasks/runs/unknown/status')).status).toBe(404);
    expect((await call('DELETE', `/v1/task/${task.id}`)).status).toBe(200);
    expect((await call('GET', `/v1/task/${task.id}`)).status).toBe(404);
  });

  it('stores site actions per host', async () => {
    const saved = await call('POST', '/v1/site-actions', {
      host: '127.0.0.1:4999',
      name: 'search',
      input_schema: { type: 'object', required: ['query'] },
      steps: [{ action: 'fill', target: '#q', text: '{{ input.query }}' }, { action: 'press', key: 'Enter' }],
    });
    expect(saved.status, saved.text).toBe(200);
    const replaced = await call('POST', '/v1/site-actions', { host: '127.0.0.1:4999', name: 'search', steps: [{ action: 'press', key: 'Enter' }] });
    expect(replaced.json.data.id).toBe(saved.json.data.id);
    expect((await call('GET', '/v1/site-actions?host=127.0.0.1:4999')).json.data.count).toBe(1);
    expect((await call('GET', '/v1/site-actions?host=other.test')).json.data.count).toBe(0);
    expect((await call('POST', `/v1/site-actions/${saved.json.data.id}/run?sessionId=missing`, {})).status).toBe(404);
    expect((await call('DELETE', `/v1/site-actions/${saved.json.data.id}`)).status).toBe(200);
    expect((await call('DELETE', `/v1/site-actions/${saved.json.data.id}`)).status).toBe(404);
  });

  it('answers 501 with the standard error body for what is not implemented', async () => {
    const generate = await call('POST', '/v2/tasks/generate', { prompt: 'x' });
    expect(generate.status).toBe(501);
    expect(generate.json).toEqual({ error: { code: 501, message: 'POST /v2/tasks/generate is not implemented on this platform.' } });
    const status = await call('GET', '/v2/tasks/some-task/generation-status');
    expect(status.status).toBe(501);
    expect(status.json.error.code).toBe(501);
  });

  it('reports agent state for sessions and documents the routes', async () => {
    expect((await call('GET', '/v1/sessions/pending-interventions')).json.data).toEqual({ count: 0, items: [] });
    expect((await call('GET', '/v1/sessions/missing/agent/requested-human-intervention')).status).toBe(404);
    expect((await call('POST', '/v1/sessions/missing/agent/pause')).status).toBe(404);
    expect((await call('POST', '/v1/sessions/missing/agent/respond-to-human-intervention', { response: 'ok' })).status).toBe(404);
    expect((await call('GET', '/v1/tools/perform-web-task/missing/status')).status).toBe(404);
    expect((await call('GET', '/v1/identities/dynamic/state/missing')).status).toBe(404);

    const document = (await call('GET', '/v1/openapi.json')).json as { paths: Record<string, unknown> };
    for (const route of [
      '/v1/identities/{identityId}/reauthenticate',
      '/v1/applications/{applicationId}/auth-flows/{authFlowId}',
      '/v1/tools/perform-web-task',
      '/v1/task/{taskId}/{taskVersion}',
      '/v2/tasks/{taskId}/run',
      '/v1/tools/execute-code',
    ]) {
      expect(document.paths[route], route).toBeTruthy();
    }
  });
});
