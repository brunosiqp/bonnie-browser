import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEMO_EMAIL,
  DEMO_PASSWORD,
  MAIL_EMAIL,
  MAIL_PASSWORD,
  startTargetApp,
  TOTP_EMAIL,
  TOTP_PASSWORD,
  TOTP_SECRET,
  type TargetApp,
} from '@bonnie/test-target';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockProvider, type LlmRequest, type ScriptedReply } from './agent/llm.js';
import { PageDriver } from './automation/page-driver.js';
import { ChromiumProcDriver } from './engine/chromium-proc.js';
import { createPlatform, type Platform } from './platform.js';

/**
 * Identities, the agent and tasks against a real Chrome or Edge installation
 * and the local synthetic target app. Everything stays on 127.0.0.1 and every
 * account, password and code below is fake.
 */

const executable = (() => {
  try {
    return new ChromiumProcDriver().executable();
  } catch {
    return null;
  }
})();

async function waitFor<T>(probe: () => Promise<T> | T, timeoutMs = 20_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Finds the number of an element in the page snapshot the model was shown. */
function refOf(request: LlmRequest, pattern: RegExp): number {
  const content = request.messages.at(-1)?.content ?? '';
  for (const line of content.split('\n')) {
    const match = /^\[(\d+)\] (.*)$/.exec(line);
    if (match && pattern.test(match[2] as string)) return Number(match[1]);
  }
  throw new Error(`No element matches ${pattern} in the observation.`);
}

describe.skipIf(!executable)('identities, agent and tasks end to end (real browser)', () => {
  let platform: Platform;
  let target: TargetApp;
  let dataDir: string;
  let applicationId: string;
  let passwordFlowId: string;
  let sharedSession: string;

  const api = async (method: string, route: string, body?: unknown): Promise<{ status: number; json: any; text: string }> => {
    const response = await fetch(`${platform.url}${route}`, {
      method,
      headers: { 'bonnie-api-key': platform.apiKey, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  };

  const useMock = (replies: ScriptedReply[]): MockProvider => {
    const provider = new MockProvider(replies);
    platform.llm.register('mock', provider, { default: true });
    return provider;
  };

  /** Database, vault and key files: where a leaked secret would end up. */
  const storedText = (): string =>
    readdirSync(dataDir)
      .map((name) => path.join(dataDir, name))
      .filter((file) => statSync(file).isFile())
      .map((file) => readFileSync(file).toString('latin1'))
      .join('\n');

  const createIdentity = async (body: Record<string, unknown>): Promise<{ status: number; json: any; text: string }> =>
    api('POST', '/v1/identities', { source: `${target.url}/login`, application_id: applicationId, validate: true, ...body });

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-automation-e2e-'));
    target = await startTargetApp();
    platform = createPlatform({
      dataDir,
      port: 0,
      scheduler: false,
      sessionDefaults: { headless: true, recording: false },
      llmProviders: { mock: new MockProvider([]) },
      // The synthetic inbox of the target application listens on loopback.
      otpInboxTargets: { allowPrivateTargets: true },
    });
    await platform.start();

    const application = await api('POST', '/v1/applications', { source: target.url, name: 'Acme Portal' });
    applicationId = application.json.data.id as string;
    const flow = await api('POST', `/v1/applications/${applicationId}/auth-flows`, {
      name: 'Password',
      methods: ['username_password', 'authenticator'],
      is_recommended: true,
      login: { login_url: '/login', verify: { url: '/account' }, timeout_ms: 15_000 },
    });
    passwordFlowId = flow.json.data.id as string;
    sharedSession = (await api('POST', '/v1/sessions', {})).json.data.id as string;
  }, 120_000);

  afterAll(async () => {
    await platform?.stop();
    await target?.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 120_000);

  it(
    'logs in with user name and password and reuses the stored state afterwards',
    async () => {
      const created = await createIdentity({
        name: 'Demo',
        credentials: [{ type: 'username_password', username: DEMO_EMAIL, password: DEMO_PASSWORD }],
      });
      expect(created.status, created.text).toBe(200);
      expect(created.json.data.authentication).toMatchObject({ status: 'authenticated', method: 'task' });
      expect(created.json.data.status).toBe('validated');
      expect(created.text).not.toContain(DEMO_PASSWORD);
      const identityId = created.json.data.id as string;

      // A session that carries the identity starts already logged in.
      const session = await api('POST', '/v1/sessions', { identities: [{ id: identityId }] });
      expect(session.status, session.text).toBe(200);
      const sessionId = session.json.data.id as string;
      expect(platform.identities.outcomeOf(sessionId, identityId)).toEqual({ status: 'authenticated', method: 'profile' });
      const controller = platform.engine.get(sessionId)?.controller;
      if (!controller) throw new Error('The session has no controller.');
      const driver = new PageDriver(controller);
      await driver.goto(`${target.url}/account`);
      expect(await driver.textOf({ selector: '[data-testid="account-email"]' })).toBe(DEMO_EMAIL);
      expect((await api('DELETE', `/v1/sessions/${sessionId}`)).status).toBe(200);

      const audit = platform.identities.listAudit(identityId);
      expect(audit.map((entry) => entry.action)).toEqual(expect.arrayContaining(['created', 'authenticated']));
      expect(JSON.stringify(audit)).not.toContain(DEMO_PASSWORD);
      expect(storedText()).not.toContain(DEMO_PASSWORD);
    },
    120_000,
  );

  it(
    'answers a time-based second factor with a locally generated code',
    async () => {
      const created = await createIdentity({
        name: 'Authenticator',
        credentials: [
          { type: 'username_password', username: TOTP_EMAIL, password: TOTP_PASSWORD },
          { type: 'authenticator', secret: TOTP_SECRET },
        ],
      });
      expect(created.json.data.authentication, created.text).toMatchObject({ status: 'authenticated', method: 'task' });
      expect(created.text).not.toContain(TOTP_SECRET);
      expect(storedText()).not.toContain(TOTP_SECRET);
      expect(storedText()).not.toContain(TOTP_PASSWORD);
    },
    120_000,
  );

  it(
    'reads a code sent by e-mail from the configured inbox',
    async () => {
      const flow = await api('POST', `/v1/applications/${applicationId}/auth-flows`, {
        name: 'Password and e-mail code',
        methods: ['username_password'],
        login: {
          login_url: '/login',
          verify: { url: '/account' },
          second_factor: 'email',
          otp_inbox: { url: `${target.url}/api/mailbox/{account}` },
          timeout_ms: 15_000,
        },
      });
      const created = await createIdentity({
        name: 'Mail',
        auth_flow_id: flow.json.data.id,
        credentials: [{ type: 'username_password', username: MAIL_EMAIL, password: MAIL_PASSWORD }],
      });
      expect(created.json.data.authentication, created.text).toMatchObject({ status: 'authenticated', method: 'task' });
      expect(target.state.mailbox.get(MAIL_EMAIL)?.length).toBeGreaterThan(0);
    },
    120_000,
  );

  it(
    'reports rejected credentials without repeating them',
    async () => {
      const wrong = 'synthetic-wrong-Passw0rd-3310';
      const created = await createIdentity({
        name: 'Wrong',
        auth_flow_id: passwordFlowId,
        credentials: [{ type: 'username_password', username: DEMO_EMAIL, password: wrong }],
      });
      expect(created.status, created.text).toBe(200);
      expect(created.json.data.authentication.status).toBe('failed');
      expect(created.json.data.authentication.error).toMatch(/rejected/);
      expect(created.json.data.status).toBe('failed');
      expect(created.text).not.toContain(wrong);
      expect(storedText()).not.toContain(wrong);
    },
    120_000,
  );

  it(
    'logs in inside a running session, waiting for a code delivered through the API',
    async () => {
      const flow = await api('POST', `/v1/applications/${applicationId}/auth-flows`, {
        name: 'Password and external code',
        methods: ['username_password'],
        login: { login_url: '/login', verify: { url: '/account' }, second_factor: 'event', timeout_ms: 15_000 },
      });
      const identity = await createIdentity({
        name: 'Mail by hand',
        auth_flow_id: flow.json.data.id,
        validate: false,
        credentials: [{ type: 'username_password', username: MAIL_EMAIL, password: MAIL_PASSWORD }],
      });
      const identityId = identity.json.data.id as string;
      const sessionId = (await api('POST', '/v1/sessions', {})).json.data.id as string;
      const before = target.state.mailbox.get(MAIL_EMAIL)?.length ?? 0;

      const started = await api('POST', `/v1/identities/dynamic/start/${sessionId}`, { identity_id: identityId });
      expect(started.status, started.text).toBe(200);
      expect((await api('POST', `/v1/identities/dynamic/start/${sessionId}`, { identity_id: identityId })).status).toBe(409);
      await waitFor(
        async () => (await api('GET', `/v1/identities/dynamic/state/${sessionId}`)).json.data.status === 'awaiting_input',
        30_000,
        'the login to wait for a code',
      );
      const messages = target.state.mailbox.get(MAIL_EMAIL) ?? [];
      expect(messages.length).toBe(before + 1);
      const code = messages.at(-1)?.code as string;
      expect((await api('POST', `/v1/identities/dynamic/resolve/${sessionId}`, { code })).status).toBe(200);
      const final = await api('POST', `/v1/identities/dynamic/finalize/${sessionId}`, { timeout: 60 });
      expect(final.json.data, final.text).toMatchObject({ identity_id: identityId, status: 'authenticated' });
      expect((await api('GET', `/v1/identities/${identityId}`)).json.data.status).toBe('validated');
      await api('DELETE', `/v1/sessions/${sessionId}`);
    },
    120_000,
  );

  it(
    'conceals typed secrets on screen and only types them on the allowed site',
    async () => {
      const controller = platform.engine.get(sharedSession)?.controller;
      if (!controller) throw new Error('The session has no controller.');
      const scope = platform.identities.scopeFor(sharedSession);
      scope.register({ name: 'badge', value: 'synthetic-badge-4471', domains: ['127.0.0.1'] });
      scope.register({ name: 'elsewhere', value: 'synthetic-other-9902', domains: ['example.test'] });
      const driver = new PageDriver(controller, { scope });
      await driver.goto(`${target.url}/form`);

      await driver.fill({ selector: '#full_name' }, '<secret>badge</secret>');
      const typed = await driver.evaluate<{ value: string; security: string }>(
        `(() => { const el = document.querySelector('#full_name'); return { value: el.value, security: getComputedStyle(el).webkitTextSecurity }; })()`,
      );
      expect(typed).toEqual({ value: 'synthetic-badge-4471', security: 'disc' });

      await expect(driver.fill({ selector: '#notes' }, '<secret>elsewhere</secret>')).rejects.toMatchObject({ code: 'secret' });
      expect(await driver.textOf({ selector: '#notes' }, 'value')).toBe('');

      // Code running in the sandbox reads the field back masked.
      const read = await api('POST', `/v1/tools/execute-code?sessionId=${sharedSession}`, {
        code: 'console.log(await page.text("#full_name", "value")); return await page.evaluate("document.querySelector(\'#full_name\').value");',
      });
      expect(read.json.data, read.text).toEqual({ status: 'completed', result: '<secret>badge</secret>', logs: ['<secret>badge</secret>'] });
    },
    120_000,
  );

  it(
    'runs the agent loop with a secret placeholder and never shows the value to the model',
    async () => {
      const logins = target.state.counters.loginSuccess;
      const mock = useMock([
        (request) => ({ action: 'type', ref: refOf(request, /^textbox "E-mail"/), text: DEMO_EMAIL, thought: 'Fill the e-mail.' }),
        (request) => ({ action: 'type', ref: refOf(request, /^textbox "Password"/), text: '<secret>portal_password</secret>', submit: true }),
        (request) => ({
          action: 'done',
          success: true,
          result: { signed_in: /Signed in as/.test(request.messages.at(-1)?.content ?? ''), echo: `pw=${DEMO_PASSWORD}` },
        }),
      ]);
      const run = await api('POST', '/v1/tools/perform-web-task', {
        prompt: 'Log in to the portal.',
        url: `${target.url}/login`,
        secret_values: { portal_password: DEMO_PASSWORD },
        tags: ['agent-e2e'],
      });
      expect(run.status, run.text).toBe(200);
      expect(run.json.data).toMatchObject({
        status: 'COMPLETED',
        steps: 3,
        result: { signed_in: true, echo: 'pw=<secret>portal_password</secret>' },
        tags: ['agent-e2e'],
      });
      expect(target.state.counters.loginSuccess).toBe(logins + 1);
      expect(run.text).not.toContain(DEMO_PASSWORD);
      expect(JSON.stringify(mock.requests)).not.toContain(DEMO_PASSWORD);
      expect(mock.requests[0]?.messages.at(-1)?.content).toContain('<secret>portal_password</secret>');

      const status = await api('GET', `/v1/tools/perform-web-task/${run.json.data.workflowId}/status`);
      expect(status.json.data.status).toBe('COMPLETED');
      expect(status.json.data.transcript).toHaveLength(3);
      expect(status.text).toContain('<secret>portal_password</secret>');
      expect(status.text).not.toContain(DEMO_PASSWORD);
      expect(storedText()).not.toContain(DEMO_PASSWORD);
      // The session started for the run was ended.
      expect(platform.engine.get(run.json.data.sessionId as string)).toBeUndefined();
    },
    120_000,
  );

  it(
    'pauses the agent for a human and continues with the answer',
    async () => {
      useMock([
        { action: 'ask_human', question: 'Which plan should be requested?' },
        (request) => ({ action: 'done', success: true, result: /human answered: enterprise/.test(request.messages.at(-1)?.content ?? '') ? 'enterprise' : 'unknown' }),
      ]);
      const started = await api('POST', `/v1/tools/perform-web-task?sessionId=${sharedSession}`, {
        prompt: 'Find out which plan to request.',
        human_intervention: true,
        async: true,
      });
      expect(started.json.data, started.text).toMatchObject({ status: 'RUNNING', sessionId: sharedSession });
      const pending = await waitFor(async () => {
        const list = await api('GET', '/v1/sessions/pending-interventions');
        return list.json.data.count === 1 ? list.json.data.items[0] : null;
      });
      expect(pending).toMatchObject({ session_id: sharedSession, message: 'Which plan should be requested?', source: 'agent' });
      const own = await api('GET', `/v1/sessions/${sharedSession}/agent/requested-human-intervention`);
      expect(own.json.data.count).toBe(1);
      const answered = await api('POST', `/v1/sessions/${sharedSession}/agent/respond-to-human-intervention`, {
        request_id: pending.request_id,
        response: 'enterprise',
      });
      expect(answered.status).toBe(200);
      const done = await waitFor(async () => {
        const status = await api('GET', `/v1/tools/perform-web-task/${started.json.data.workflowId}/status`);
        return status.json.data.status === 'RUNNING' ? null : status.json.data;
      });
      expect(done).toMatchObject({ status: 'COMPLETED', result: 'enterprise' });
      // The session was not started by the run, so it is still alive.
      expect(platform.engine.get(sharedSession)?.phase).toBe('ready');
    },
    120_000,
  );

  it(
    'runs a task deterministically, repairs a broken step with the model and keeps the history',
    async () => {
      const definition = {
        start_url: `${target.url}/form`,
        input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
        steps: [
          { action: 'fill', target: '#full_name', text: '{{ input.name }}' },
          { action: 'select', target: { role: 'combobox', name: 'Plan' }, value: 'Pro' },
          { action: 'fill', target: '#notes', text: 'ref {{ upper(input.code) }}' },
          { action: 'click', target: '#send-button-that-was-renamed', goal: 'Submit the service request form' },
          { action: 'wait', target: '[data-testid="form-confirmation"]' },
          { action: 'extract', target: '[data-testid="submission-id"]', as: 'submission' },
          { action: 'extract', target: '[data-testid="summary-plan"]', as: 'plan' },
          { action: 'assert', expression: 'plan == "pro"' },
          { action: 'code', code: 'return { shout: vars.submission.toLowerCase(), title: await page.evaluate("document.title") };', as: 'computed' },
        ],
        output: { id: '{{ submission }}', plan: '{{ plan }}', lower: '{{ computed.shout }}' },
      };
      const created = await api('POST', '/v1/task', { name: 'service-request', definition });
      expect(created.status, created.text).toBe(200);
      const taskId = created.json.data.id as string;

      expect((await api('POST', '/v1/task/run/service-request', { input: {} })).status).toBe(400);

      const mock = useMock([(request) => ({ ref: refOf(request, /^button "Send request"/) })]);
      const submissions = target.state.submissions.length;
      const run = await api('POST', '/v1/task/run/service-request', { input: { name: 'Avery Hart', code: 'x1' } });
      expect(run.status, run.text).toBe(200);
      const id = target.state.submissions.at(-1)?.id as string;
      expect(run.json.data).toMatchObject({
        task_id: taskId,
        version: 1,
        status: 'completed',
        trigger: 'api',
        output: { id, plan: 'pro', lower: id.toLowerCase() },
        error: null,
      });
      expect(target.state.submissions).toHaveLength(submissions + 1);
      expect(target.state.submissions.at(-1)).toMatchObject({ fullName: 'Avery Hart', plan: 'pro', notes: 'ref X1' });
      const steps = run.json.data.steps as Array<{ path: string; action: string; status: string; healed_target?: unknown }>;
      expect(steps.map((step) => step.status)).toEqual(['ok', 'ok', 'ok', 'healed', 'ok', 'ok', 'ok', 'ok', 'ok']);
      expect(steps[3]?.healed_target).toEqual({ selector: '[data-testid="form-submit"]' });
      // The model was consulted once, only for the step that failed.
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.messages.at(-1)?.content).toContain('Goal of the step: Submit the service request form');

      // Without the fallback the same step fails the run.
      const strict = await api('POST', '/v1/task/run', {
        definition: { ...definition, agent_fallback: false },
        input: { name: 'Blake Ito', code: 'x2' },
      });
      expect(strict.json.data, strict.text).toMatchObject({ status: 'failed', task_id: null, output: null });
      expect(strict.json.data.error).toMatch(/Step 3 \(click\) failed/);

      // Scheduled run: due schedules start the deployed version.
      useMock([(request) => ({ ref: refOf(request, /^button "Send request"/) })]);
      const scheduled = await api('PUT', `/v1/task/${taskId}`, { schedule: { cron: '* * * * *', input: { name: 'Casey Jensen', code: 's1' } } });
      const due = new Date(Date.parse(scheduled.json.data.next_run_at as string) + 1000);
      expect(await platform.tasks.tick(new Date(Date.parse(scheduled.json.data.next_run_at as string) - 1000))).toEqual([]);
      const startedIds = await platform.tasks.tick(due);
      expect(startedIds).toHaveLength(1);
      expect(await platform.tasks.tick(due)).toEqual([]);
      await platform.tasks.idle();
      expect(target.state.submissions.at(-1)).toMatchObject({ fullName: 'Casey Jensen', notes: 'ref S1' });
      expect(Date.parse((await api('GET', `/v1/task/${taskId}`)).json.data.next_run_at as string)).toBeGreaterThan(due.getTime());

      const history = await api('GET', `/v1/task/${taskId}/executions`);
      expect(history.json.data.count).toBe(2);
      expect(history.json.data.items.map((item: { trigger: string; status: string }) => [item.trigger, item.status])).toEqual([
        ['schedule', 'completed'],
        ['api', 'completed'],
      ]);
      const one = await api('GET', `/v1/task/${taskId}/executions/${startedIds[0]}`);
      expect(one.json.data).toMatchObject({ id: startedIds[0], trigger: 'schedule', input: { name: 'Casey Jensen', code: 's1' } });

      // The asynchronous form answers with a run id that can be polled.
      useMock([(request) => ({ ref: refOf(request, /^button "Send request"/) })]);
      const background = await api('POST', `/v2/tasks/${taskId}/run`, { input: { name: 'Devon Kovac', code: 'a1' } });
      expect(background.json.data, background.text).toMatchObject({ status: 'running' });
      const finished = await waitFor(async () => {
        const status = await api('GET', `/v2/tasks/runs/${background.json.data.runId}/status`);
        return status.json.data.status === 'running' ? null : status.json.data;
      }, 60_000);
      expect(finished).toMatchObject({ runId: background.json.data.runId, status: 'completed' });
    },
    240_000,
  );

  it(
    'runs sandboxed code and site actions against a session',
    async () => {
      const code = await api('POST', `/v1/tools/execute-code?sessionId=${sharedSession}`, {
        input: { base: target.url },
        code: `
          await page.goto(input.base + '/table');
          const rows = await page.extract('[data-testid="table-row"]', { id: { selector: '[data-col="id"]' }, name: { selector: '[data-col="name"]' } });
          console.log('rows', rows.length);
          return { count: rows.length, first: rows[0].id, process: typeof process, title: await page.evaluate('document.title') };
        `,
      });
      expect(code.status, code.text).toBe(200);
      expect(code.json.data).toMatchObject({ status: 'completed', result: { count: 25, process: 'undefined' }, logs: ['rows 25'] });
      expect(code.json.data.result.first).toBeTruthy();

      const failing = await api('POST', `/v1/tools/execute-code?sessionId=${sharedSession}`, { code: 'for (;;) {}', timeout: 20 });
      expect(failing.json.data).toMatchObject({ status: 'failed', result: null });

      const action = await api('POST', '/v1/site-actions', {
        host: new URL(target.url).host,
        name: 'request-service',
        input_schema: { type: 'object', required: ['name'] },
        steps: [
          { action: 'navigate', url: '/form' },
          { action: 'fill', target: '#full_name', text: '{{ input.name }}' },
          { action: 'click', target: { role: 'button', name: 'Send request' } },
          { action: 'extract', target: '[data-testid="submission-id"]', as: 'id' },
        ],
      });
      expect(action.status, action.text).toBe(200);
      expect((await api('POST', `/v1/site-actions/${action.json.data.id}/run?sessionId=${sharedSession}`, { params: {} })).status).toBe(400);
      const ran = await api('POST', `/v1/site-actions/${action.json.data.id}/run?sessionId=${sharedSession}`, { params: { name: 'Emery Lund' } });
      expect(ran.json.data, ran.text).toMatchObject({ status: 'completed', trigger: 'site_action:request-service' });
      expect(ran.json.data.output).toEqual({ id: target.state.submissions.at(-1)?.id });
      expect(target.state.submissions.at(-1)?.fullName).toBe('Emery Lund');

      // The same action as a step of a task run in that session.
      const nested = await api('POST', '/v1/task/run', {
        session_id: sharedSession,
        definition: {
          steps: [
            { action: 'site_action', name: 'request-service', params: { name: '{{ input.who }}' }, as: 'made' },
            { action: 'assert', expression: 'startsWith(made.id, "SUB-")' },
          ],
          output: '{{ made.id }}',
        },
        input: { who: 'Avery Ito' },
      });
      expect(nested.json.data, nested.text).toMatchObject({ status: 'completed', output: target.state.submissions.at(-1)?.id });
      expect(target.state.submissions.at(-1)?.fullName).toBe('Avery Ito');
    },
    180_000,
  );
});
