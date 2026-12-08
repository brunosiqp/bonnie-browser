// Contract tests of the platform API. Everything runs on 127.0.0.1 against the
// built packages; every account, password, code and key below is synthetic.
//
//   node --test --test-concurrency=1 tests/contract/contract.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ChromiumProcDriver, MockProvider, createPlatform } from '../../packages/platform/dist/index.js';
import { Bonnie } from '../../packages/sdk-ts/dist/index.js';
import { verifyHmac } from '../../packages/vault/dist/index.js';
import { TOTP_EMAIL, TOTP_PASSWORD, TOTP_SECRET, startTargetApp } from '../../tools/test-target/dist/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_SESSION = 'contract-page-session';

const browserFound = (() => {
  try {
    return Boolean(new ChromiumProcDriver().executable());
  } catch {
    return false;
  }
})();

/** A driver without a browser: enough of the protocol for a session to become ready. */
function createStubDriver() {
  return {
    name: 'stub',
    capabilities: { newContexts: false, profiles: false, headless: true },
    async launch() {
      const connect = async () => {
        const listeners = [];
        const closers = [];
        return {
          send(raw) {
            const message = JSON.parse(raw);
            let result = {};
            if (message.method === 'Target.getTargets') {
              result = { targetInfos: [{ targetId: 'page-1', type: 'page', url: 'about:blank', title: 'Blank' }] };
            } else if (message.method === 'Target.attachToTarget') {
              result = { sessionId: PAGE_SESSION };
            } else if (message.method === 'DOM.getDocument') {
              result = { root: { nodeId: 1 } };
            }
            queueMicrotask(() => {
              for (const listener of listeners) listener(JSON.stringify({ id: message.id, result }));
            });
          },
          onMessage: (listener) => void listeners.push(listener),
          onClose: (listener) => void closers.push(listener),
          close() {
            for (const closer of closers) closer();
          },
        };
      };
      return {
        pid: null,
        connect,
        version: async () => ({ Browser: 'Stub/1.0', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/stub' }),
        targets: async () => [],
        onExit: () => undefined,
        close: async () => undefined,
      };
    },
  };
}

function newDataDir() {
  return mkdtempSync(path.join(tmpdir(), 'bonnie-contract-'));
}

function removeDir(dir) {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** A platform whose sessions never start a browser. */
async function startStubPlatform(options = {}) {
  const dataDir = newDataDir();
  const platform = createPlatform({
    dataDir,
    port: 0,
    scheduler: false,
    drivers: { stub: createStubDriver() },
    defaultDriver: 'stub',
    sessionDefaults: { headless: true, recording: false },
    ...options,
  });
  await platform.start();
  return {
    platform,
    async close() {
      await platform.stop();
      removeDir(dataDir);
    },
  };
}

function apiFor(getPlatform) {
  return async (method, route, body, headers) => {
    const platform = getPlatform();
    const response = await fetch(`${platform.url}${route}`, {
      method,
      headers: headers ?? {
        'bonnie-api-key': platform.apiKey,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, json, text };
  };
}

/** A request with full control over the `Host` header, which `fetch` does not allow. */
function rawRequest(platform, route, headers) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: platform.port, path: route, method: 'GET', headers, setHost: false },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: response.statusCode, json, text });
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

function assertErrorBody(response, status) {
  assert.equal(response.status, status, response.text);
  assert.ok(response.json && typeof response.json === 'object', `not JSON: ${response.text}`);
  assert.deepEqual(Object.keys(response.json), ['error'], response.text);
  assert.deepEqual(Object.keys(response.json.error).sort(), ['code', 'message'], response.text);
  assert.equal(response.json.error.code, status);
  assert.equal(typeof response.json.error.message, 'string');
  assert.ok(response.json.error.message.length > 0);
}

async function waitFor(probe, timeoutMs = 20_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Finds the number of an element in the page snapshot the model was shown. */
function refOf(request, pattern) {
  const content = request.messages.at(-1)?.content ?? '';
  for (const line of content.split('\n')) {
    const match = /^\[(\d+)\] (.*)$/.exec(line);
    if (match && pattern.test(match[2])) return Number(match[1]);
  }
  throw new Error(`No element matches ${pattern} in the observation.`);
}

// ---------------------------------------------------------------------------

describe('authentication, origin checks and error format', () => {
  let running;
  const api = apiFor(() => running.platform);

  before(async () => {
    running = await startStubPlatform();
  });
  after(async () => {
    await running?.close();
  });

  test('a request without an API key answers 401', async () => {
    assertErrorBody(await api('GET', '/v1/sessions', undefined, {}), 401);
  });

  test('a request with an unknown API key answers 401', async () => {
    assertErrorBody(await api('GET', '/v1/sessions', undefined, { 'bonnie-api-key': 'synthetic-wrong-key' }), 401);
    assertErrorBody(await api('GET', '/v1/sessions', undefined, { authorization: 'Bearer synthetic-wrong-key' }), 401);
  });

  test('the key is accepted in the bonnie-api-key header and as Authorization: Bearer', async () => {
    const direct = await api('GET', '/v1/sessions');
    assert.equal(direct.status, 200, direct.text);
    const bearer = await api('GET', '/v1/sessions', undefined, { authorization: `Bearer ${running.platform.apiKey}` });
    assert.equal(bearer.status, 200, bearer.text);
    assert.deepEqual(bearer.json, direct.json);
  });

  test('the health probe needs no key', async () => {
    const health = await api('GET', '/health', undefined, {});
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
  });

  test('a foreign Origin answers 403, even with a valid key', async () => {
    const response = await api('GET', '/v1/sessions', undefined, {
      'bonnie-api-key': running.platform.apiKey,
      origin: 'https://foreign.example',
    });
    assertErrorBody(response, 403);
    const own = await api('GET', '/v1/sessions', undefined, {
      'bonnie-api-key': running.platform.apiKey,
      origin: running.platform.url,
    });
    assert.equal(own.status, 200, own.text);
  });

  test('a foreign Host answers 403, even with a valid key', async () => {
    const foreign = await rawRequest(running.platform, '/v1/sessions', {
      host: 'foreign.example',
      'bonnie-api-key': running.platform.apiKey,
    });
    assertErrorBody(foreign, 403);
    const health = await rawRequest(running.platform, '/health', { host: `foreign.example:${running.platform.port}` });
    assertErrorBody(health, 403);
    const loopback = await rawRequest(running.platform, '/v1/sessions', {
      host: `localhost:${running.platform.port}`,
      'bonnie-api-key': running.platform.apiKey,
    });
    assert.equal(loopback.status, 200, loopback.text);
  });

  test('errors are rendered as {error:{code,message}}', async () => {
    assertErrorBody(await api('GET', '/v1/no-such-route'), 404);
    assertErrorBody(await api('GET', '/v1/sessions/00000000-0000-0000-0000-000000000000'), 404);
    assertErrorBody(await api('POST', '/v1/webhooks', {}), 400);
    assertErrorBody(await api('GET', '/v1/sessions?limit=not-a-number'), 400);
    const malformed = await fetch(`${running.platform.url}/v1/webhooks`, {
      method: 'POST',
      headers: { 'bonnie-api-key': running.platform.apiKey, 'content-type': 'application/json' },
      body: '{not json',
    });
    assertErrorBody({ status: malformed.status, text: '', json: await malformed.json() }, 400);
    assertErrorBody(await api('GET', '/v2/tasks/contract-probe/generation-status'), 501);
  });

  test('the OpenAPI document lists the registered routes and matches the exported copy', async () => {
    const live = await api('GET', '/v1/openapi.json');
    assert.equal(live.status, 200);
    assert.equal(live.json.openapi, '3.1.0');
    for (const route of ['/v1/sessions', '/v1/sessions/{session_id}', '/v1/webhooks', '/v1/task', '/v1/identities']) {
      assert.ok(live.json.paths[route], `${route} is missing from the document`);
    }
    const exported = path.join(HERE, '..', '..', 'docs', 'api', 'openapi.json');
    if (!existsSync(exported)) return;
    const saved = JSON.parse(readFileSync(exported, 'utf8'));
    assert.deepEqual(
      Object.entries(live.json.paths).flatMap(([route, item]) => Object.keys(item).map((method) => `${method} ${route}`)),
      Object.entries(saved.paths).flatMap(([route, item]) => Object.keys(item).map((method) => `${method} ${route}`)),
      'docs/api/openapi.json is out of date; run node tools/contract/export-openapi.mjs',
    );
  });
});

describe('the two kinds of 429', () => {
  test('the request rate limit answers 429 with Retry-After', async () => {
    const running = await startStubPlatform({ rateLimit: { requestsPerMinute: 2 } });
    const api = apiFor(() => running.platform);
    try {
      assert.equal((await api('GET', '/v1/profiles')).status, 200);
      assert.equal((await api('GET', '/v1/profiles')).status, 200);
      const limited = await api('GET', '/v1/profiles');
      assertErrorBody(limited, 429);
      const retryAfter = limited.headers.get('retry-after');
      assert.match(String(retryAfter), /^\d+$/, 'Retry-After must be a number of seconds');
      assert.ok(Number(retryAfter) >= 1 && Number(retryAfter) <= 60, `Retry-After out of range: ${retryAfter}`);
      assert.ok(limited.headers.get('ratelimit'), 'RateLimit header expected');
      assert.ok(limited.headers.get('ratelimit-policy'), 'RateLimit-Policy header expected');
    } finally {
      await running.close();
    }
  });

  test('the session creation rate limit answers 429 with Retry-After', async () => {
    const running = await startStubPlatform({ rateLimit: { sessionCreationsPerMinute: 1 } });
    const api = apiFor(() => running.platform);
    try {
      assert.equal((await api('POST', '/v1/sessions', {})).status, 200);
      const limited = await api('POST', '/v1/sessions', {});
      assertErrorBody(limited, 429);
      assert.match(String(limited.headers.get('retry-after')), /^\d+$/);
    } finally {
      await running.close();
    }
  });

  test('the concurrent session limit answers 429 without Retry-After', async () => {
    const running = await startStubPlatform({ maxConcurrentSessions: 1 });
    const api = apiFor(() => running.platform);
    try {
      const first = await api('POST', '/v1/sessions', {});
      assert.equal(first.status, 200, first.text);
      const limited = await api('POST', '/v1/sessions', {});
      assertErrorBody(limited, 429);
      assert.equal(limited.headers.get('retry-after'), null, 'a concurrency limit must not carry Retry-After');
      // Ending the session frees the slot at once.
      assert.equal((await api('DELETE', `/v1/sessions/${first.json.data.id}`)).status, 200);
      const again = await api('POST', '/v1/sessions', {});
      assert.equal(again.status, 200, again.text);
    } finally {
      await running.close();
    }
  });
});

describe('with a real headless browser (chromium-proc) and the target app', { skip: !browserFound && 'no Chromium based browser found' }, () => {
  let platform;
  let target;
  let dataDir;
  const api = apiFor(() => platform);
  const HEADLESS = { browser: { headless: { active: true } }, session: { recording: { active: false } } };

  const useMock = (replies) => {
    const provider = new MockProvider(replies);
    platform.llm.register('mock', provider, { default: true });
    return provider;
  };

  before(async () => {
    dataDir = newDataDir();
    target = await startTargetApp();
    platform = createPlatform({
      dataDir,
      port: 0,
      scheduler: false,
      defaultDriver: 'chromium-proc',
      sessionDefaults: { headless: true, recording: false },
      llmProviders: { mock: new MockProvider([]) },
      // Webhook targets on loopback are refused unless the operator lists them.
      resources: { webhooks: { allowedTargets: [`127.0.0.1:${target.port}`] } },
    });
    await platform.start();
  });

  after(async () => {
    await platform?.stop();
    await target?.close();
    removeDir(dataDir);
  });

  test('session life cycle: create, goto, screenshot, pages, recording listed after the end', { timeout: 180_000 }, async () => {
    const created = await api('POST', '/v1/sessions', {
      browser: { driver: 'chromium-proc', headless: { active: true } },
      session: { recording: { active: true }, tags: ['contract'] },
    });
    assert.equal(created.status, 200, created.text);
    const session = created.json.data;
    assert.match(session.id, /^[0-9a-f-]{8,}$/i);
    assert.match(session.cdp_url, /^ws:\/\/127\.0\.0\.1:\d+\/cdp\?/);
    assert.ok(session.live_view_url.includes(`/live/${session.id}?token=`));
    assert.ok(!created.text.includes(platform.apiKey), 'the API key must never appear in session URLs');

    try {
      const detail = await api('GET', `/v1/sessions/${session.id}`);
      assert.equal(detail.json.data.status, 'ready', detail.text);
      assert.equal(detail.json.data.driver, 'chromium-proc');
      assert.equal(detail.json.data.headless, true);
      assert.deepEqual(detail.json.data.tags, ['contract']);

      const moved = await api('POST', `/v1/sessions/${session.id}/goto`, { url: `${target.url}/table` });
      assert.equal(moved.status, 200, moved.text);
      assertErrorBody(await api('POST', `/v1/sessions/${session.id}/goto`, { url: 'file:///C:/synthetic.txt' }), 400);

      const page = await waitFor(async () => {
        const pages = await api('GET', `/v1/sessions/${session.id}/pages`);
        assert.equal(pages.status, 200, pages.text);
        assert.equal(pages.json.data.count, pages.json.data.items.length);
        return pages.json.data.items.find((item) => item.url === `${target.url}/table`);
      }, 15_000, 'the page list to show the navigation');
      assert.equal(typeof page.title, 'string');
      assert.equal(typeof page.id, 'string');

      const shot = await fetch(`${platform.url}/v1/sessions/${session.id}/screenshot`, {
        headers: { 'bonnie-api-key': platform.apiKey },
      });
      assert.equal(shot.status, 200);
      assert.equal(shot.headers.get('content-type'), 'image/png');
      const image = Buffer.from(await shot.arrayBuffer());
      assert.deepEqual([...image.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      assert.ok(image.length > 1000, `screenshot too small: ${image.length} bytes`);

      const running = await api('GET', `/v1/sessions/${session.id}/recordings`);
      assert.equal(running.json.data.count, 1, running.text);
      assert.equal(running.json.data.items[0].status, 'recording');
      const active = await api('GET', '/v1/sessions/all/status');
      assert.ok(active.json.data.items.some((item) => item.session_id === session.id));
    } finally {
      const ended = await api('DELETE', `/v1/sessions/${session.id}`);
      assert.equal(ended.status, 200, ended.text);
      assert.deepEqual(ended.json, { data: { status: 'success' } });
    }

    const after = await api('GET', `/v1/sessions/${session.id}`);
    assert.equal(after.json.data.status, 'terminated');
    assert.equal(after.json.data.end_reason, 'requested');
    assert.equal((await api('GET', `/v1/sessions/${session.id}/pages`)).status >= 400, true);

    const recordings = await api('GET', `/v1/sessions/${session.id}/recordings`);
    assert.equal(recordings.status, 200, recordings.text);
    assert.equal(recordings.json.data.count, 1, recordings.text);
    const recording = recordings.json.data.items[0];
    assert.equal(recording.is_primary, true);
    assert.notEqual(recording.status, 'recording');
    assert.ok(recording.size > 0, `empty recording: ${JSON.stringify(recording)}`);
    const video = await fetch(`${platform.url}/v1/sessions/${session.id}/recordings/primary/fetch`, {
      headers: { 'bonnie-api-key': platform.apiKey },
    });
    assert.equal(video.status, 200);
    assert.match(String(video.headers.get('content-type')), /^video\//);
    assert.ok((await video.arrayBuffer()).byteLength > 500);
  });

  test('the page list reports the document title after a navigation', { timeout: 120_000 }, async () => {
    const created = await api('POST', '/v1/sessions', HEADLESS);
    assert.equal(created.status, 200, created.text);
    const id = created.json.data.id;
    try {
      assert.equal((await api('POST', `/v1/sessions/${id}/goto`, { url: `${target.url}/table` })).status, 200);
      let last = null;
      const titled = await waitFor(async () => {
        const pages = await api('GET', `/v1/sessions/${id}/pages`);
        last = pages.json.data.items.map((item) => ({ url: item.url, title: item.title }));
        return pages.json.data.items.some((item) => item.title === 'Employee table - Acme Portal');
      }, 8000, 'the title').catch(() => false);
      assert.ok(titled, `GET /pages never showed the document title "Employee table - Acme Portal"; last answer: ${JSON.stringify(last)}`);
    } finally {
      await api('DELETE', `/v1/sessions/${id}`);
    }
  });

  test('a signed webhook reaches the target app and its HMAC signature verifies', { timeout: 120_000 }, async () => {
    // A loopback target that is not on the allow list is refused.
    assertErrorBody(await api('POST', '/v1/webhooks', { url: 'http://127.0.0.1:9/hook', subscribed_events: ['*'] }), 400);

    const registered = await api('POST', '/v1/webhooks', {
      url: `${target.url}/webhook-sink`,
      description: 'contract sink',
      subscribed_events: ['session.*'],
    });
    assert.equal(registered.status, 201, registered.text);
    const { id, secret } = registered.json;
    assert.match(secret, /^[0-9a-f]{64}$/);
    const listed = await api('GET', '/v1/webhooks');
    assert.ok(listed.json.webhooks.some((hook) => hook.id === id));
    assert.ok(!listed.text.includes(secret), 'the signing secret is only returned once');

    const deliveryOf = (eventId) =>
      waitFor(() => target.state.webhooks.find((delivery) => delivery.headers['bonnie-event-id'] === eventId), 20_000, `delivery of ${eventId}`);

    try {
      // 1. The test event of the API.
      const sent = await api('POST', `/v1/webhooks/${id}/test`, { event_type: 'session.created' });
      assert.equal(sent.status, 202, sent.text);
      const delivery = await deliveryOf(sent.json.external_event_id);
      const signature = delivery.headers['bonnie-signature'];
      assert.match(signature, /^t=\d+,v1=[0-9a-f]{64}$/);
      assert.equal(verifyHmac(secret, delivery.body, signature), true, 'the signature must verify with the returned secret');
      assert.equal(verifyHmac(secret, Buffer.from(delivery.bodyBase64, 'base64'), signature), true);
      assert.equal(verifyHmac(secret, `${delivery.body} `, signature), false, 'a changed body must not verify');
      assert.equal(verifyHmac('0'.repeat(64), delivery.body, signature), false, 'another secret must not verify');
      assert.equal(delivery.headers['bonnie-event-type'], 'session.created');
      assert.equal(delivery.headers['bonnie-delivery-attempt'], '1');
      assert.equal(delivery.headers['content-type'], 'application/json');
      const envelope = JSON.parse(delivery.body);
      assert.equal(envelope.id, sent.json.external_event_id);
      assert.equal(envelope.type, 'session.created');
      assert.equal(envelope.data.webhook_id, id);

      // 2. Real events of a session, each of them signed.
      const session = await api('POST', '/v1/sessions', HEADLESS);
      assert.equal(session.status, 200, session.text);
      assert.equal((await api('DELETE', `/v1/sessions/${session.json.data.id}`)).status, 200);
      const real = await waitFor(() => {
        const mine = target.state.webhooks.filter((entry) => {
          try {
            return JSON.parse(entry.body).data?.session_id === session.json.data.id;
          } catch {
            return false;
          }
        });
        return ['session.created', 'session.ready', 'session.terminated'].every((type) =>
          mine.some((entry) => entry.headers['bonnie-event-type'] === type),
        )
          ? mine
          : null;
      }, 20_000, 'the session events');
      for (const entry of real) {
        assert.equal(verifyHmac(secret, entry.body, entry.headers['bonnie-signature']), true, `bad signature on ${entry.headers['bonnie-event-type']}`);
      }

      const history = await waitFor(async () => {
        const events = await api('GET', `/v1/webhooks/${id}/events?limit=100`);
        assert.equal(events.status, 200, events.text);
        const row = events.json.events.find((event) => event.external_event_id === sent.json.external_event_id);
        return row?.status === 'succeeded' ? row : null;
      }, 10_000, 'the delivery to be recorded as succeeded');
      assert.equal(history.response_status, 200);
      assert.equal(history.attempt, 1);
    } finally {
      assert.deepEqual((await api('DELETE', `/v1/webhooks/${id}`)).json, { ok: true });
    }
    assert.equal((await api('GET', `/v1/webhooks/${id}`)).status, 404);
  });

  test('an identity with a TOTP second factor logs in to the target app', { timeout: 180_000 }, async () => {
    const application = await api('POST', '/v1/applications', { source: target.url, name: 'Contract Portal' });
    assert.equal(application.status, 200, application.text);
    const applicationId = application.json.data.id;
    const flow = await api('POST', `/v1/applications/${applicationId}/auth-flows`, {
      name: 'Password and authenticator',
      methods: ['username_password', 'authenticator'],
      is_recommended: true,
      login: { login_url: '/login', verify: { url: '/account' }, timeout_ms: 15_000 },
    });
    assert.equal(flow.status, 200, flow.text);

    const logins = target.state.counters.loginSuccess;
    const created = await api('POST', '/v1/identities', {
      source: `${target.url}/login`,
      application_id: applicationId,
      validate: true,
      name: 'Contract authenticator',
      credentials: [
        { type: 'username_password', username: TOTP_EMAIL, password: TOTP_PASSWORD },
        { type: 'authenticator', secret: TOTP_SECRET },
      ],
    });
    assert.equal(created.status, 200, created.text);
    assert.equal(TOTP_EMAIL, 'totp@acme.test');
    assert.equal(created.json.data.authentication.status, 'authenticated', created.text);
    assert.equal(created.json.data.status, 'validated');
    assert.equal(target.state.counters.loginSuccess, logins + 1, 'the target app must have seen one successful login');
    assert.ok([...target.state.sessions.values()].some((entry) => entry.email === TOTP_EMAIL));
    assert.ok(!created.text.includes(TOTP_SECRET), 'the TOTP secret must not be echoed');
    assert.ok(!created.text.includes(TOTP_PASSWORD), 'the password must not be echoed');

    const fetched = await api('GET', `/v1/identities/${created.json.data.id}`);
    assert.equal(fetched.status, 200, fetched.text);
    assert.equal(fetched.json.data.status, 'validated');
    assert.ok(!fetched.text.includes(TOTP_SECRET) && !fetched.text.includes(TOTP_PASSWORD));
  });

  test('a task runs on request and on schedule, repairing a broken step with the mock provider', { timeout: 240_000 }, async () => {
    const definition = {
      start_url: `${target.url}/form`,
      input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      steps: [
        { action: 'fill', target: '#full_name', text: '{{ input.name }}' },
        { action: 'click', target: '#send-button-that-was-renamed', goal: 'Submit the service request form' },
        { action: 'wait', target: '[data-testid="form-confirmation"]' },
        { action: 'extract', target: '[data-testid="submission-id"]', as: 'submission' },
      ],
      output: { id: '{{ submission }}' },
    };
    const created = await api('POST', '/v1/task', { name: 'contract-request', definition });
    assert.equal(created.status, 200, created.text);
    const taskId = created.json.data.id;

    // Input that does not satisfy the schema is refused before anything runs.
    assertErrorBody(await api('POST', '/v1/task/run/contract-request', { input: {} }), 400);

    // On request: the model is consulted once, only for the step that failed.
    const mock = useMock([(request) => ({ ref: refOf(request, /^button "Send request"/) })]);
    const before = target.state.submissions.length;
    const run = await api('POST', '/v1/task/run/contract-request', { input: { name: 'Avery Hart' } });
    assert.equal(run.status, 200, run.text);
    assert.equal(run.json.data.status, 'completed', run.text);
    assert.equal(run.json.data.trigger, 'api');
    assert.equal(run.json.data.task_id, taskId);
    assert.equal(target.state.submissions.length, before + 1);
    assert.equal(target.state.submissions.at(-1).fullName, 'Avery Hart');
    assert.deepEqual(run.json.data.output, { id: target.state.submissions.at(-1).id });
    assert.deepEqual(run.json.data.steps.map((step) => step.status), ['ok', 'healed', 'ok', 'ok']);
    assert.equal(mock.requests.length, 1);

    // Without the fallback the same step fails the run.
    const strict = await api('POST', '/v1/task/run', {
      definition: { ...definition, agent_fallback: false },
      input: { name: 'Blake Ito' },
    });
    assert.equal(strict.status, 200, strict.text);
    assert.equal(strict.json.data.status, 'failed', strict.text);
    assert.match(strict.json.data.error, /Step 1 \(click\) failed/);

    // On schedule: a due schedule starts the deployed version, fallback included.
    const scheduledMock = useMock([(request) => ({ ref: refOf(request, /^button "Send request"/) })]);
    const scheduled = await api('PUT', `/v1/task/${taskId}`, { schedule: { cron: '* * * * *', input: { name: 'Casey Jensen' } } });
    assert.equal(scheduled.status, 200, scheduled.text);
    const nextRun = Date.parse(scheduled.json.data.next_run_at);
    assert.ok(Number.isFinite(nextRun), `next_run_at missing: ${scheduled.text}`);
    assert.deepEqual(await platform.tasks.tick(new Date(nextRun - 1000)), [], 'nothing is due before next_run_at');
    const started = await platform.tasks.tick(new Date(nextRun + 1000));
    assert.equal(started.length, 1);
    await platform.tasks.idle();
    assert.equal(target.state.submissions.at(-1).fullName, 'Casey Jensen');
    assert.equal(scheduledMock.requests.length, 1);

    const execution = await api('GET', `/v1/task/${taskId}/executions/${started[0]}`);
    assert.equal(execution.status, 200, execution.text);
    assert.equal(execution.json.data.trigger, 'schedule');
    assert.equal(execution.json.data.status, 'completed', execution.text);
    assert.deepEqual(execution.json.data.steps.map((step) => step.status), ['ok', 'healed', 'ok', 'ok']);
    const history = await api('GET', `/v1/task/${taskId}/executions`);
    assert.deepEqual(
      history.json.data.items.map((item) => [item.trigger, item.status]),
      [
        ['schedule', 'completed'],
        ['api', 'completed'],
      ],
    );
    assert.ok(Date.parse((await api('GET', `/v1/task/${taskId}`)).json.data.next_run_at) > nextRun);
    assert.equal((await api('DELETE', `/v1/task/${taskId}`)).status, 200);
  });

  test('the TypeScript SDK creates, lists and ends a session', { timeout: 120_000 }, async () => {
    const bonnie = new Bonnie({ apiKey: platform.apiKey, baseURL: platform.url });
    assert.equal((await bonnie.health()).status, 'ok');
    const session = await bonnie.sessions.create({ ...HEADLESS, session: { ...HEADLESS.session, tags: ['contract-sdk'] } });
    let ended = false;
    try {
      assert.ok(session.id);
      assert.match(session.cdp_url, /^ws:\/\/127\.0\.0\.1:\d+\/cdp\?/);
      const active = await bonnie.sessions.listActive();
      assert.ok(active.items.some((item) => item.session_id === session.id));
      const page = await bonnie.sessions.list({ limit: 50, sort_order: 'desc' });
      assert.ok(page.sessions.some((item) => item.id === session.id));
      assert.equal((await bonnie.sessions.retrieve(session.id)).status, 'ready');
      assert.equal((await bonnie.sessions.delete(session.id)).status, 'success');
      ended = true;
    } finally {
      if (!ended) await bonnie.sessions.delete(session.id).catch(() => undefined);
    }
    assert.equal((await bonnie.sessions.retrieve(session.id)).status, 'terminated');
    assert.ok(!(await bonnie.sessions.listActive()).items.some((item) => item.session_id === session.id));
    const error = await new Bonnie({ apiKey: 'synthetic-wrong-key', baseURL: platform.url, maxRetries: 0 }).sessions
      .listActive()
      .catch((caught) => caught);
    assert.equal(error.status, 401);
  });
});
