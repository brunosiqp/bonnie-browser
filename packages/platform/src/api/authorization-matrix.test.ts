import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { Platform } from '../platform.js';
import { TOKEN_SCOPES, TOKEN_SCOPE_ACCESS, type TokenScope } from '../schema/requests.js';
import { HOST, createHarness, waitFor } from '../testing/harness.js';
import { API_SCOPES, LEGACY_SCOPES } from './auth.js';
import type { RouteDefinition } from './route.js';
import { heldAsyncResults } from './routes/sessions.js';
import { allRoutes } from './server.js';

/**
 * Who may call what. The first half walks every registered route with one API
 * key per scope; the second half covers the checks that depend on the request
 * and the isolation between sessions. A route added without a scope, or a new
 * public route, fails here until it is listed.
 */

// --------------------------------------------------------------- the oracle

/** What a scope includes besides itself, written out independently of the implementation. */
const INCLUDES: Record<string, string[]> = {
  'sessions:interact': ['sessions:view'],
  'sessions:cdp': ['sessions:interact', 'sessions:view'],
  'sessions:control': ['sessions:cdp', 'sessions:interact', 'sessions:view'],
};

function grants(held: string, required: string): boolean {
  if (held === '*' || held === required) return true;
  if (held === `${required.split(':')[0]}:*`) return true;
  return INCLUDES[held]?.includes(required) ?? false;
}

/** Every single scope a key is tried with: the declared ones, the legacy one and the wildcards. */
const HELD_SCOPES: string[] = [...API_SCOPES, ...LEGACY_SCOPES, 'sessions:*', 'tasks:*', '*'];
const keyFor = (scope: string): string => `only-${scope}`;

// ------------------------------------------------------------------- routes

interface Endpoint {
  /** `METHOD path`, with the path as registered. */
  label: string;
  method: RouteDefinition['method'];
  url: string;
  route: RouteDefinition;
}

/** Requests that would otherwise wait or need a particular shape to come back quickly. */
const BODIES: Record<string, unknown> = {
  // Without a timeout the call waits a minute for an event nobody sends.
  'POST /v1/events/:event_name/wait': { timeoutMs: 1 },
};

function endpoints(): Endpoint[] {
  return allRoutes().flatMap((route) =>
    [route.path, ...(route.aliases ?? [])].map((path) => ({
      label: `${route.method} ${path}`,
      method: route.method,
      url: path.replace(/:[A-Za-z0-9_]+/g, 'missing'),
      route,
    })),
  );
}

const ALL = endpoints();
const KEY_ROUTES = ALL.filter((endpoint) => (endpoint.route.auth ?? 'key') === 'key');
const OTHER_ROUTES = ALL.filter((endpoint) => (endpoint.route.auth ?? 'key') !== 'key');

/**
 * Routes that answer without any credential. Each one is public on purpose;
 * adding a route here is a decision, not a formality.
 */
const PUBLIC_ROUTES: Record<string, { body?: unknown }> = {
  // Liveness probe: says "ok" and the version, nothing else.
  'GET /health': {},
  // Public half of the request signing key. Sites need it to verify signed requests; it is meant to be published.
  'GET /.well-known/http-message-signatures-directory': {},
  // How an agent without a key asks for one. It only files a request (at most 20 wait at once, a few per minute
  // per address) that a person holding `agent_access:write` has to approve with the code the agent shows;
  // nothing is granted by the call.
  'POST /v1/agent-access': { body: { agent_name: 'Matrix probe' } },
};

/**
 * Routes that authenticate the request themselves, with the credential they
 * take and the refusal a request without one gets.
 */
const SELF_AUTHENTICATED_ROUTES: Record<string, { url: string; refusal: number; credential: string }> = {
  'GET /live/:session_id': { url: '/live/missing', refusal: 401, credential: 'live view session token in ?token=' },
  'GET /cdp/:session_id/json/version': { url: '/cdp/missing/json/version', refusal: 401, credential: 'cdp session token in ?token=, or API key with sessions:cdp in a header' },
  'GET /cdp/:session_id/json/list': { url: '/cdp/missing/json/list', refusal: 401, credential: 'cdp session token in ?token=, or API key with sessions:cdp in a header' },
  'GET /cdp/:session_id/json': { url: '/cdp/missing/json', refusal: 401, credential: 'cdp session token in ?token=, or API key with sessions:cdp in a header' },
  'GET /v1/agent-access/challenge': {
    url: '/v1/agent-access/challenge?request_id=missing',
    refusal: 401,
    credential: 'poll token of the access request, as a bearer token',
  },
  'GET /v1/volumes/:volume_id/files/signed-download': {
    url: '/v1/volumes/missing/files/signed-download',
    refusal: 403,
    credential: 'signed URL from the download route',
  },
  'PUT /v1/volumes/:volume_id/files/signed-upload': {
    url: '/v1/volumes/missing/files/signed-upload',
    refusal: 403,
    credential: 'signed, single-use URL from the upload-url route',
  },
};

const harness = createHarness();
afterAll(async () => {
  await harness.closeAll();
  harness.cleanup();
});

interface Answer {
  status: number;
  message: string;
  body: Record<string, any>;
}

function caller(platform: Platform) {
  return async (method: RouteDefinition['method'], url: string, key: string | null, body?: unknown): Promise<Answer> => {
    const hasBody = method !== 'GET' && method !== 'DELETE';
    const response = await platform.app.inject({
      method,
      url,
      headers: { host: HOST, ...(key === null ? {} : { 'bonnie-api-key': key }) },
      ...(hasBody ? { payload: (body ?? {}) as object } : {}),
    });
    let parsed: Record<string, any> = {};
    try {
      parsed = response.json() as Record<string, any>;
    } catch {
      // Some answers are not JSON.
    }
    return { status: response.statusCode, message: String(parsed['error']?.message ?? ''), body: parsed };
  };
}

// ---------------------------------------------------------------------------

describe('authorization matrix: every route', () => {
  let platform: Platform;
  let call: ReturnType<typeof caller>;

  beforeAll(() => {
    ({ platform } = harness.open({
      apiKeys: ['test-key', ...HELD_SCOPES.map((scope) => ({ key: keyFor(scope), name: scope, scopes: [scope] }))],
      scheduler: false,
      maxConcurrentSessions: 1000,
      rateLimit: { requestsPerMinute: 100_000, sessionCreationsPerMinute: 100_000 },
    }));
    call = caller(platform);
  });

  it('knows the routes it is talking about', () => {
    expect(KEY_ROUTES.length).toBeGreaterThan(130);
    expect(new Set(ALL.map((endpoint) => endpoint.label)).size).toBe(ALL.length);
  });

  it('declares a known scope on every route that takes an API key', () => {
    const known: readonly string[] = API_SCOPES;
    const problems: string[] = [];
    for (const { label, route } of KEY_ROUTES) {
      if (!route.scope) problems.push(`${label}: no scope`);
      for (const scope of [route.scope, ...(route.alsoRequires ?? []), ...(route.conditionalScopes ?? []).map((entry) => entry.scope)]) {
        if (scope !== undefined && !known.includes(scope)) problems.push(`${label}: unknown scope ${scope}`);
      }
    }
    expect(problems).toEqual([]);
    // The legacy umbrella is honoured on keys, never asked for by a route.
    expect(known).not.toContain('sessions:control');
    for (const scope of ['sessions:view', 'sessions:interact', 'sessions:cdp']) expect(known).toContain(scope);
  });

  it('uses every declared scope on at least one route', () => {
    const used = new Set(
      KEY_ROUTES.flatMap(({ route }) => [route.scope, ...(route.alsoRequires ?? []), ...(route.conditionalScopes ?? []).map((entry) => entry.scope)]),
    );
    // `sessions:cdp` guards the gateway, which authenticates on its own; it is also a conditional scope of routes.
    expect(API_SCOPES.filter((scope) => !used.has(scope))).toEqual([]);
  });

  it('answers 401 without a key and with an unknown key, on every route that takes one', async () => {
    const problems: string[] = [];
    for (const { label, method, url } of KEY_ROUTES) {
      for (const [who, key] of [
        ['no key', null],
        ['unknown key', 'not-a-key'],
      ] as const) {
        const answer = await call(method, url, key, BODIES[label]);
        if (answer.status !== 401 || answer.message !== 'Missing or invalid API key.') {
          problems.push(`${label} with ${who}: ${answer.status} ${answer.message}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('answers 401 to a key that was revoked', async () => {
    const { record, key } = platform.apiKeys.create('revoked', ['*']);
    expect((await call('GET', '/v1/sessions', key)).status).toBe(200);
    platform.store.revokeApiKey(record.id);
    for (const { label, method, url } of KEY_ROUTES.slice(0, 25)) {
      expect((await call(method, url, key, BODIES[label])).status, label).toBe(401);
    }
  });

  it.each(HELD_SCOPES)('lets a key holding only %s reach exactly the routes that scope covers', async (held) => {
    const problems: string[] = [];
    let allowedCount = 0;
    for (const { label, method, url, route } of KEY_ROUTES) {
      const required = [route.scope as string, ...(route.alsoRequires ?? [])];
      const missing = required.find((scope) => !grants(held, scope));
      const answer = await call(method, url, keyFor(held), BODIES[label]);
      if (missing !== undefined) {
        if (answer.status !== 403 || answer.message !== `The API key does not grant ${missing}.`) {
          problems.push(`${label}: expected 403 naming ${missing}, got ${answer.status} ${answer.message}`);
        }
      } else {
        allowedCount += 1;
        // Past the route check. It may still be a 400 or a 404: the path names nothing that exists.
        // The one 403 that can follow is a conditional scope of the route that this key does not hold.
        const conditional = (route.conditionalScopes ?? [])
          .map((entry) => entry.scope)
          .filter((scope) => !grants(held, scope))
          .map((scope) => `The API key does not grant ${scope}.`);
        if (answer.status === 401 || (answer.status === 403 && !conditional.includes(answer.message))) {
          problems.push(`${label}: expected to be let through, got ${answer.status} ${answer.message}`);
        }
      }
    }
    expect(problems).toEqual([]);
    if (held === '*') expect(allowedCount).toBe(KEY_ROUTES.length);
    else expect(allowedCount).toBeLessThan(KEY_ROUTES.length);
  });

  it('lets a key through once it holds every scope a route lists', async () => {
    const multi = KEY_ROUTES.filter(({ route }) => (route.alsoRequires ?? []).length > 0);
    expect(multi.length).toBeGreaterThan(0);
    for (const { label, method, url, route } of multi) {
      const required = [route.scope as string, ...(route.alsoRequires ?? [])];
      const { key } = platform.apiKeys.create(`all of ${label}`, required);
      const answer = await call(method, url, key, BODIES[label]);
      expect([401, 403], `${label}: ${answer.status} ${answer.message}`).not.toContain(answer.status);
      // One scope short is refused, whichever one is missing.
      for (const dropped of required) {
        const { key: partial } = platform.apiKeys.create(`${label} without ${dropped}`, required.filter((scope) => scope !== dropped));
        const refused = await call(method, url, partial, BODIES[label]);
        expect(refused.status, `${label} without ${dropped}`).toBe(403);
        expect(refused.message).toBe(`The API key does not grant ${dropped}.`);
      }
    }
  });

  it('lists every route that takes no API key, and nothing else', () => {
    const listed = [...Object.keys(PUBLIC_ROUTES), ...Object.keys(SELF_AUTHENTICATED_ROUTES)].sort();
    expect(OTHER_ROUTES.map((endpoint) => endpoint.label).sort()).toEqual(listed);
    for (const endpoint of OTHER_ROUTES) {
      const expected = endpoint.label in PUBLIC_ROUTES ? 'none' : 'custom';
      expect(endpoint.route.auth, endpoint.label).toBe(expected);
    }
  });

  it('refuses a request without credentials on every route that authenticates on its own', async () => {
    for (const [label, { url, refusal }] of Object.entries(SELF_AUTHENTICATED_ROUTES)) {
      const method = label.split(' ')[0] as RouteDefinition['method'];
      const bare = await call(method, url, null);
      expect(bare.status, label).toBe(refusal);
      expect(bare.message, label).not.toBe('');
      // Something that only looks like a credential fares no better.
      const separator = url.includes('?') ? '&' : '?';
      const forged = await platform.app.inject({
        method,
        url: `${url}${separator}token=st_forged`,
        headers: { host: HOST, authorization: 'Bearer forged' },
        ...(method === 'GET' ? {} : { payload: 'x' }),
      });
      expect(forged.statusCode, `${label} forged`).toBeGreaterThanOrEqual(400);
      expect(forged.statusCode, `${label} forged`).toBeLessThan(500);
      expect([401, 403], `${label} forged`).toContain(forged.statusCode);
    }
  });

  it('keeps an API key out of the routes that take a session token or a signed URL', async () => {
    const session = await platform.engine.create({});
    // The live view takes session tokens only, whatever the key may do elsewhere.
    expect((await call('GET', `/live/${session.id}`, 'test-key')).status).toBe(401);
    const asQuery = await platform.app.inject({ method: 'GET', url: `/live/${session.id}?token=test-key`, headers: { host: HOST } });
    expect(asQuery.statusCode).toBe(401);
    expect((await call('GET', '/v1/volumes/missing/files/signed-download', 'test-key')).status).toBe(403);
    expect((await call('PUT', '/v1/volumes/missing/files/signed-upload', 'test-key')).status).toBe(403);
    // The gateway takes an API key, but only one that grants a DevTools Protocol connection.
    for (const held of HELD_SCOPES) {
      const answer = await call('GET', `/cdp/${session.id}/json/version`, keyFor(held));
      const allowed = grants(held, 'sessions:cdp');
      expect(answer.status, held).toBe(allowed ? 200 : 403);
      if (!allowed) expect(answer.message).toBe('The API key does not grant sessions:cdp.');
    }
    await platform.engine.terminate(session.id, 'requested');
  });

  it('answers the public routes without a credential', async () => {
    for (const [label, { body }] of Object.entries(PUBLIC_ROUTES)) {
      const [method, url] = label.split(' ') as [RouteDefinition['method'], string];
      const answer = await call(method, url, null, body);
      expect(answer.status, label).toBeGreaterThanOrEqual(200);
      expect(answer.status, label).toBeLessThan(300);
    }
    // What the pairing request hands back is a request, not access.
    const requested = await call('POST', '/v1/agent-access', null, { agent_name: 'Matrix probe', scopes: ['sessions:read'] });
    expect(requested.body['data'].api_key).toBeUndefined();
    expect((await call('GET', '/v1/sessions', requested.body['data'].poll_token)).status).toBe(401);
    expect((await call('GET', '/v1/sessions', requested.body['data'].user_code)).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------

interface DynamicCase {
  name: string;
  method?: RouteDefinition['method'];
  url: string;
  body?: unknown;
  /** Scopes that get the request past the route check. */
  base: string[];
  /** The scope the request additionally needs because of what it asks for. */
  needs: string;
}

const CODE_STEP = { action: 'code', code: 'return 1;' };
const PLAIN_STEP = { action: 'navigate', url: 'https://example.com/' };
const WITH_IDENTITY = { identities: [{ id: 'missing-identity' }] };

/** What each way of putting a resource into a session configuration needs. */
const CONFIG_CASES: Array<{ what: string; config: Record<string, unknown>; needs: string; held?: string[] }> = [
  { what: 'identities', config: WITH_IDENTITY, needs: 'identities:read' },
  { what: 'a profile', config: { browser: { profile: { name: 'saved' } } }, needs: 'profiles:read' },
  { what: 'a profile it persists', config: { browser: { profile: { name: 'saved', persist: true } } }, needs: 'profiles:write', held: ['profiles:read'] },
  { what: 'extensions', config: { browser: { extensions: ['missing-extension'] } }, needs: 'extensions:read' },
  { what: 'a volume', config: { browser: { volume: { id: 'missing-volume' } } }, needs: 'volumes:write' },
  { what: 'a read-only volume', config: { browser: { volume: { id: 'missing-volume', read_only: true } } }, needs: 'volumes:read' },
  { what: 'integrations', config: { integrations: [{ id: 'missing-integration' }] }, needs: 'integrations:read' },
];

/** Routes that take a session configuration, and where it goes in the body. */
const CONFIG_ROUTES: Array<{ route: string; url: string; base: string[]; wrap: (config: Record<string, unknown>) => unknown; method?: RouteDefinition['method'] }> = [
  { route: 'POST /v1/sessions', url: '/v1/sessions', base: ['sessions:write'], wrap: (config) => config },
  { route: 'POST /v1/sessions/async', url: '/v1/sessions/async', base: ['sessions:write'], wrap: (config) => config },
  { route: 'POST /v1/batch-sessions', url: '/v1/batch-sessions', base: ['batches:write'], wrap: (configuration) => ({ count: 1, configuration }) },
  // Runs answer right away (`async`), so a run that is let through does not hold the test up.
  {
    route: 'POST /v1/task/run (definition sent along)',
    url: '/v1/task/run',
    base: ['tasks:run'],
    wrap: (session) => ({ definition: { steps: [PLAIN_STEP], session }, async: true }),
  },
  {
    route: 'POST /v1/task/run (session in the body)',
    url: '/v1/task/run',
    base: ['tasks:run'],
    wrap: (session) => ({ definition: { steps: [PLAIN_STEP] }, session, async: true }),
  },
  { route: 'POST /v1/task/run/:taskName', url: '/v1/task/run/plain', base: ['tasks:run'], wrap: (session) => ({ session, async: true }) },
  { route: 'POST /v1/task/:taskId/:taskVersion', url: '/v1/task/plain/1', base: ['tasks:run'], wrap: (session) => ({ session, async: true }) },
  { route: 'POST /v2/tasks/:taskId/run', url: '/v2/tasks/plain/run', base: ['tasks:run'], wrap: (session) => ({ session }) },
  {
    route: 'POST /v1/task',
    url: '/v1/task',
    base: ['tasks:write'],
    wrap: (session) => ({ name: `stored-${Math.random().toString(36).slice(2)}`, definition: { steps: [PLAIN_STEP], session } }),
  },
  { route: 'PUT /v1/task/:taskId', url: '/v1/task/editable', method: 'PUT', base: ['tasks:write'], wrap: (session) => ({ definition: { steps: [PLAIN_STEP], session } }) },
  { route: 'POST /v1/task/:taskId/draft', url: '/v1/task/editable/draft', base: ['tasks:write'], wrap: (session) => ({ definition: { steps: [PLAIN_STEP], session } }) },
];

const DYNAMIC_CASES: DynamicCase[] = [
  ...CONFIG_ROUTES.flatMap(({ route, url, base, wrap, method }) =>
    CONFIG_CASES.map(({ what, config, needs, held }) => ({
      name: `${route} with ${what}`,
      ...(method ? { method } : {}),
      url,
      body: wrap(config),
      base: [...base, ...(held ?? [])],
      needs,
    })),
  ),

  // Retrying a batch starts sessions with the configuration stored for it, for the key that asks now.
  ...CONFIG_CASES.map(({ what, needs, held }, index) => ({
    name: `POST /v1/batch-sessions/:batch_id/retry of a batch whose sessions use ${what}`,
    url: `/v1/batch-sessions/{batch-${String.fromCharCode(97 + index)}}/retry`,
    base: ['batches:write', ...(held ?? [])],
    needs,
  })),

  // A stored task brings its own session configuration.
  { name: 'POST /v1/task/run/:taskName of a task whose sessions carry identities', url: '/v1/task/run/with-identity', base: ['tasks:run'], needs: 'identities:read' },
  { name: 'POST /v1/task/run of a task whose sessions carry identities', url: '/v1/task/run', body: { name: 'with-identity' }, base: ['tasks:run'], needs: 'identities:read' },
  { name: 'POST /v1/task/:taskId/:taskVersion of a task whose sessions carry identities', url: '/v1/task/with-identity/1', base: ['tasks:run'], needs: 'identities:read' },
  { name: 'POST /v2/tasks/:taskId/run of a task whose sessions carry identities', url: '/v2/tasks/with-identity/run', base: ['tasks:run'], needs: 'identities:read' },

  // A run pointed at a session that already exists drives that session.
  { name: 'POST /v1/task/run with session_id', url: '/v1/task/run', body: { name: 'plain', session_id: 'missing' }, base: ['tasks:run'], needs: 'sessions:interact' },
  {
    name: 'POST /v1/task/run with session_id and a definition',
    url: '/v1/task/run',
    body: { definition: { steps: [PLAIN_STEP] }, session_id: 'missing' },
    base: ['tasks:run'],
    needs: 'sessions:interact',
  },
  { name: 'POST /v1/task/run with session_id and an unknown task', url: '/v1/task/run', body: { name: 'nope', session_id: 'missing' }, base: ['tasks:run'], needs: 'sessions:interact' },
  { name: 'POST /v1/task/run/:taskName with session_id', url: '/v1/task/run/plain', body: { session_id: 'missing' }, base: ['tasks:run'], needs: 'sessions:interact' },
  { name: 'POST /v1/task/:taskId/:taskVersion with session_id', url: '/v1/task/plain/1', body: { session_id: 'missing' }, base: ['tasks:run'], needs: 'sessions:interact' },
  { name: 'POST /v2/tasks/:taskId/run with session_id', url: '/v2/tasks/plain/run', body: { session_id: 'missing' }, base: ['tasks:run'], needs: 'sessions:interact' },
  // An identity in the body does not matter when the session already exists: the session scope does.
  {
    name: 'POST /v1/task/run with session_id, view only',
    url: '/v1/task/run',
    body: { name: 'plain', session_id: 'missing' },
    base: ['tasks:run', 'sessions:view'],
    needs: 'sessions:interact',
  },

  // Code written by the caller, run in an existing session, is full control of it.
  {
    name: 'POST /v1/task/run with session_id and a code step',
    url: '/v1/task/run',
    body: { definition: { steps: [PLAIN_STEP, CODE_STEP] }, session_id: 'missing' },
    base: ['tasks:run', 'sessions:interact'],
    needs: 'sessions:cdp',
  },
  {
    name: 'POST /v1/task/run with session_id and a code step inside a branch',
    url: '/v1/task/run',
    body: { definition: { steps: [{ action: 'if', condition: 'true', then: [PLAIN_STEP], else: [{ action: 'for_each', items: '[1]', steps: [CODE_STEP] }] }] }, session_id: 'missing' },
    base: ['tasks:run', 'sessions:interact'],
    needs: 'sessions:cdp',
  },
  {
    name: 'POST /v1/task/run with session_id and a step that calls a site action with code',
    url: '/v1/task/run',
    body: { definition: { steps: [{ action: 'site_action', name: 'coded-action' }] }, session_id: 'missing' },
    base: ['tasks:run', 'sessions:interact'],
    needs: 'sessions:cdp',
  },
  { name: 'POST /v1/task/run/:taskName of a task with code, with session_id', url: '/v1/task/run/coder', body: { session_id: 'missing' }, base: ['tasks:run', 'sessions:interact'], needs: 'sessions:cdp' },
  { name: 'POST /v1/task/:taskId/:taskVersion of a task with code, with session_id', url: '/v1/task/coder/1', body: { session_id: 'missing' }, base: ['tasks:run', 'sessions:interact'], needs: 'sessions:cdp' },
  { name: 'POST /v2/tasks/:taskId/run of a task with code, with session_id', url: '/v2/tasks/coder/run', body: { session_id: 'missing' }, base: ['tasks:run', 'sessions:interact'], needs: 'sessions:cdp' },

  // Site actions always run in an existing session.
  { name: 'POST /v1/site-actions/:actionId/run', url: '/v1/site-actions/missing/run?sessionId=missing', base: ['tasks:run'], needs: 'sessions:interact' },
  { name: 'POST /v1/site-actions/:actionId/run of a plain action', url: '/v1/site-actions/{plain-action}/run?sessionId=missing', base: ['tasks:run'], needs: 'sessions:interact' },
  {
    name: 'POST /v1/site-actions/:actionId/run of an action with code',
    url: '/v1/site-actions/{coded-action}/run?sessionId=missing',
    base: ['tasks:run', 'sessions:interact'],
    needs: 'sessions:cdp',
  },

  // Tools pointed at an existing session.
  { name: 'POST /v1/tools/fetch/webpage?sessionId=', url: '/v1/tools/fetch/webpage?sessionId=missing', base: ['tools:use'], needs: 'sessions:interact' },
  { name: 'POST /v1/tools/screenshot?sessionId=', url: '/v1/tools/screenshot?sessionId=missing', base: ['tools:use'], needs: 'sessions:interact' },
  { name: 'POST /v1/tools/page-pdf?sessionId=', url: '/v1/tools/page-pdf?sessionId=missing', base: ['tools:use'], needs: 'sessions:interact' },
  { name: 'POST /v1/tools/screenshot?sessionId= with view only', url: '/v1/tools/screenshot?sessionId=missing', base: ['tools:use', 'sessions:view'], needs: 'sessions:interact' },
  { name: 'POST /v1/tools/perform-web-task?sessionId=', url: '/v1/tools/perform-web-task?sessionId=missing', body: { prompt: 'Read the page' }, base: ['agent:use'], needs: 'sessions:interact' },
  { name: 'POST /v1/tools/execute-code?sessionId=', url: '/v1/tools/execute-code?sessionId=missing', body: { code: 'return 1;' }, base: ['tools:use'], needs: 'sessions:cdp' },
  {
    name: 'POST /v1/tools/execute-code?sessionId= with interact only',
    url: '/v1/tools/execute-code?sessionId=missing',
    body: { code: 'return 1;' },
    base: ['tools:use', 'sessions:interact'],
    needs: 'sessions:cdp',
  },

  // A session token is that much access to the session.
  { name: 'POST /v1/sessions/:session_id/tokens for a cdp token', url: '/v1/sessions/{foreign-session}/tokens', body: { scopes: ['cdp'] }, base: ['sessions:write'], needs: 'sessions:cdp' },
  {
    name: 'POST /v1/sessions/:session_id/tokens for a cdp token, interact only',
    url: '/v1/sessions/{foreign-session}/tokens',
    body: { scopes: ['cdp'] },
    base: ['sessions:write', 'sessions:interact'],
    needs: 'sessions:cdp',
  },
  { name: 'POST /v1/sessions/:session_id/tokens for a live view token', url: '/v1/sessions/{foreign-session}/tokens', body: { scopes: ['live_view'] }, base: ['sessions:write'], needs: 'sessions:interact' },
  {
    name: 'POST /v1/sessions/:session_id/tokens for a read-only live view token',
    url: '/v1/sessions/{foreign-session}/tokens',
    body: { scopes: ['live_view_read_only'] },
    base: ['sessions:write'],
    needs: 'sessions:view',
  },
  { name: 'POST /v1/sessions/:session_id/tokens for every token scope', url: '/v1/sessions/{foreign-session}/tokens', base: ['sessions:write', 'sessions:interact'], needs: 'sessions:cdp' },
  { name: 'POST /v1/sessions/:session_id/tokens of an unknown session', url: '/v1/sessions/missing/tokens', body: { scopes: ['cdp'] }, base: ['sessions:write'], needs: 'sessions:cdp' },

  // What happened or is happening in a session is read with the access the session itself needs.
  {
    name: 'GET /v1/tools/perform-web-task/:workflowId/status of a run in a session of another key',
    method: 'GET',
    url: '/v1/tools/perform-web-task/{foreign-run}/status',
    base: ['agent:use'],
    needs: 'sessions:view',
  },
  { name: 'GET /v1/sessions/:sessionId/agent/files of a session of another key', method: 'GET', url: '/v1/sessions/{foreign-session}/agent/files', base: ['agent:use'], needs: 'sessions:view' },
  { name: 'GET /v1/sessions/:sessionId/agent/files of an unknown session', method: 'GET', url: '/v1/sessions/missing/agent/files', base: ['agent:use'], needs: 'sessions:view' },
  {
    name: 'GET /v1/sessions/:session_id/agent/requested-human-intervention of a session of another key',
    method: 'GET',
    url: '/v1/sessions/{foreign-session}/agent/requested-human-intervention',
    base: ['agent:use'],
    needs: 'sessions:view',
  },
  {
    name: 'GET /v1/identities/dynamic/state/:session_id of a session of another key',
    method: 'GET',
    url: '/v1/identities/dynamic/state/{foreign-session}',
    base: ['identities:read'],
    needs: 'sessions:view',
  },
  {
    name: 'POST /v1/identities/dynamic/finalize/:session_id of a session of another key',
    url: '/v1/identities/dynamic/finalize/{foreign-session}',
    base: ['identities:write'],
    needs: 'sessions:view',
  },
];

/** Stores an agent run as the agent service would have, without running a model. */
function storeAgentRun(platform: Platform, sessionId: string, transcript: unknown[] = []): string {
  const id = `run-${Math.random().toString(36).slice(2)}`;
  platform.store.database
    .prepare("INSERT INTO agent_runs (id, session_id, status, prompt, result, transcript, created_at) VALUES (?, ?, 'COMPLETED', ?, ?, ?, ?)")
    .run(id, sessionId, 'Read the page', JSON.stringify('done'), JSON.stringify(transcript), new Date().toISOString());
  return id;
}

describe('authorization matrix: scopes that depend on the request', () => {
  let platform: Platform;
  let call: ReturnType<typeof caller>;
  const placeholders: Record<string, string> = {};
  let keyCount = 0;

  const keyWith = (scopes: string[]): string => {
    keyCount += 1;
    return platform.apiKeys.create(`dynamic-${keyCount}`, scopes).key;
  };
  const resolve = (url: string): string => url.replace(/\{([a-z-]+)\}/g, (_, name: string) => placeholders[name] ?? `unresolved-${name}`);

  beforeAll(async () => {
    ({ platform } = harness.open({
      scheduler: false,
      maxConcurrentSessions: 1000,
      rateLimit: { requestsPerMinute: 100_000, sessionCreationsPerMinute: 100_000 },
    }));
    call = caller(platform);

    platform.tasks.create({ name: 'plain', definition: { steps: [{ action: 'navigate', url: 'https://example.com/' }] } });
    platform.tasks.create({ name: 'editable', definition: { steps: [{ action: 'navigate', url: 'https://example.com/' }] } });
    platform.tasks.create({ name: 'coder', definition: { steps: [{ action: 'code', code: 'return 1;' }] } });
    platform.tasks.create({
      name: 'with-identity',
      definition: { steps: [{ action: 'navigate', url: 'https://example.com/' }], session: { identities: [{ id: 'missing-identity' }] } },
    });
    placeholders['plain-action'] = platform.tasks.saveSiteAction({
      host: 'example.com',
      name: 'plain-action',
      steps: [{ action: 'navigate', url: 'https://example.com/' }],
    }).id;
    placeholders['coded-action'] = platform.tasks.saveSiteAction({
      host: 'example.com',
      name: 'coded-action',
      steps: [{ action: 'code', code: 'return 1;' }],
    }).id;
    // A session nobody in these cases created.
    const foreign = (await platform.engine.create({})).id;
    placeholders['foreign-session'] = foreign;
    placeholders['foreign-run'] = storeAgentRun(platform, foreign);
    // One finished batch per kind of configuration. Most of their sessions fail: what they name does not exist.
    const batches = CONFIG_CASES.map(({ config }, index) => {
      const batch = platform.resources.batches.create({ count: 1, config, apiKeyId: null, mint: () => ({}) });
      placeholders[`batch-${String.fromCharCode(97 + index)}`] = batch.id;
      return batch.id;
    });
    await waitFor(
      () => batches.every((id) => ['completed', 'failed'].includes(platform.resources.batches.get(id).status)),
      10_000,
      'the batches to settle',
    );
  });

  it('covers every route that declares a conditional scope', () => {
    const declared = allRoutes()
      .filter((route) => (route.conditionalScopes ?? []).length > 0)
      .map((route) => `${route.method} ${route.path}`);
    const covered = (label: string): boolean => DYNAMIC_CASES.some((entry) => entry.name.startsWith(label));
    expect(declared.filter((label) => !covered(label))).toEqual([]);
    // And every conditional scope of each of them, by name.
    const missing: string[] = [];
    for (const route of allRoutes()) {
      const label = `${route.method} ${route.path}`;
      for (const { scope } of route.conditionalScopes ?? []) {
        if (!DYNAMIC_CASES.some((entry) => entry.name.startsWith(label) && entry.needs === scope)) missing.push(`${label}: ${scope}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it.each(DYNAMIC_CASES)('$name needs $needs', async ({ method = 'POST', url, body, base, needs }) => {
    const target = resolve(url);
    expect(target).not.toContain('unresolved-');

    const refused = await call(method, target, keyWith(base), body);
    expect(refused.status, `${refused.status} ${refused.message}`).toBe(403);
    expect(refused.message).toBe(`The API key does not grant ${needs}.`);

    // With the scope the request is let through: whatever happens next is not about authorization.
    const allowed = await call(method, target, keyWith([...base, needs]), body);
    expect([401, 403], `${allowed.status} ${allowed.message}`).not.toContain(allowed.status);

    // Without the scope of the route itself the extra scope is worth nothing.
    const backwards = await call(method, target, keyWith([needs]), body);
    expect(backwards.status).toBe(403);
    expect(backwards.message).toBe(`The API key does not grant ${base[0]}.`);
  });

  it('does not ask for more when the request names nothing extra', async () => {
    const plain: Array<[string, string, unknown, string[]]> = [
      ['POST', '/v1/sessions', {}, ['sessions:write']],
      ['POST', '/v1/sessions', { identities: [], browser: { extensions: [] }, integrations: [] }, ['sessions:write']],
      ['POST', '/v1/batch-sessions', { count: 1 }, ['batches:write']],
      ['POST', '/v1/task/run/plain', { async: true }, ['tasks:run']],
      ['POST', '/v1/tools/fetch/webpage', {}, ['tools:use']],
      ['POST', '/v1/tools/execute-code', { code: 'return 1;' }, ['tools:use']],
    ];
    for (const [method, url, body, scopes] of plain) {
      const answer = await call(method as 'POST', url, keyWith(scopes), body);
      expect([401, 403], `${method} ${url}: ${answer.status} ${answer.message}`).not.toContain(answer.status);
    }
  });

  it('starts nothing when the scope is missing', async () => {
    const sessionsBefore = platform.store.listSessions({}).length;
    const batchesBefore = platform.resources.batches.list({ page: 1, limit: 100 }).total;
    const tasksBefore = platform.tasks.list().length;
    await call('POST', '/v1/sessions', keyWith(['sessions:write']), WITH_IDENTITY);
    await call('POST', '/v1/batch-sessions', keyWith(['batches:write']), { count: 3, configuration: WITH_IDENTITY });
    await call('POST', '/v1/task/run/with-identity', keyWith(['tasks:run']));
    await call('POST', '/v1/task', keyWith(['tasks:write']), { name: 'smuggled', definition: { steps: [PLAIN_STEP], session: WITH_IDENTITY } });
    expect(platform.store.listSessions({}).length).toBe(sessionsBefore);
    expect(platform.resources.batches.list({ page: 1, limit: 100 }).total).toBe(batchesBefore);
    expect(platform.tasks.list().length).toBe(tasksBefore);
  });

  it('shows agent runs, agent files and requests for help to the key that created the session, and to keys that may see sessions', async () => {
    const owner = keyWith(['sessions:write', 'agent:use']);
    const other = keyWith(['sessions:write', 'agent:use']);
    const lister = keyWith(['agent:use', 'sessions:read', 'sessions:write']);
    const viewer = keyWith(['agent:use', 'sessions:view']);
    const mine: string = (await call('POST', '/v1/sessions', owner, {})).body['data'].id;
    const theirs: string = (await call('POST', '/v1/sessions', other, {})).body['data'].id;
    const myRun = storeAgentRun(platform, mine, [{ step: 1, observation: 'what the page of the owner showed' }]);
    const theirRun = storeAgentRun(platform, theirs, [{ step: 1, observation: 'what the page of the other key showed' }]);
    const asked = {
      mine: platform.agent.interventions.request(mine, { message: 'Code sent to the owner' }).request.requestId,
      theirs: platform.agent.interventions.request(theirs, { message: 'Code sent to the other key' }).request.requestId,
    };

    // The creator reads what belongs to its session without holding sessions:view.
    const own = await call('GET', `/v1/tools/perform-web-task/${myRun}/status`, owner);
    expect(own.status).toBe(200);
    expect(own.body['data'].transcript).toHaveLength(1);
    expect((await call('GET', `/v1/sessions/${mine}/agent/files`, owner)).status).toBe(200);
    expect((await call('GET', `/v1/sessions/${mine}/agent/requested-human-intervention`, owner)).body['data'].count).toBe(1);

    // Another key with the same scopes reads none of it, and neither does a key that can only list sessions.
    for (const key of [other, lister]) {
      for (const url of [
        `/v1/tools/perform-web-task/${myRun}/status`,
        `/v1/sessions/${mine}/agent/files`,
        `/v1/sessions/${mine}/agent/requested-human-intervention`,
      ]) {
        const refused = await call('GET', url, key);
        expect(refused.status, url).toBe(403);
        expect(refused.message, url).toBe('The API key does not grant sessions:view.');
        expect(JSON.stringify(refused.body), url).not.toContain('owner');
      }
    }
    expect((await call('GET', `/v1/tools/perform-web-task/${theirRun}/status`, owner)).status).toBe(403);
    expect((await call('GET', '/v1/tools/perform-web-task/unknown-run/status', owner)).status).toBe(404);

    // The list of open requests holds what the key may see, and only that.
    const pendingFor = async (key: string): Promise<string[]> => {
      const answer = await call('GET', '/v1/sessions/pending-interventions', key);
      expect(answer.status).toBe(200);
      expect(answer.body['data'].count).toBe(answer.body['data'].items.length);
      const known = [asked.mine, asked.theirs];
      return (answer.body['data'].items as Array<{ request_id: string }>).map((item) => item.request_id).filter((id) => known.includes(id)).sort();
    };
    expect(await pendingFor(owner)).toEqual([asked.mine]);
    expect(await pendingFor(other)).toEqual([asked.theirs]);
    expect(await pendingFor(lister)).toEqual([]);
    expect(await pendingFor(viewer)).toEqual([asked.mine, asked.theirs].sort());
    for (const url of [`/v1/tools/perform-web-task/${myRun}/status`, `/v1/sessions/${theirs}/agent/requested-human-intervention`]) {
      expect((await call('GET', url, viewer)).status, url).toBe(200);
    }
    await platform.engine.terminate(mine, 'requested');
    await platform.engine.terminate(theirs, 'requested');
    // A finished run stays readable by the key that created its session.
    expect((await call('GET', `/v1/tools/perform-web-task/${myRun}/status`, owner)).status).toBe(200);
    expect((await call('GET', `/v1/tools/perform-web-task/${myRun}/status`, other)).status).toBe(403);
  });

  it('separates waiting for an event from signalling one', async () => {
    const reader = keyWith(['events:read']);
    const writer = keyWith(['events:write']);
    const wait = (key: string) => call('POST', '/v1/events/matrix.split/wait', key, { timeoutMs: 1 });
    const signal = (key: string) => call('POST', '/v1/events/matrix.split', key, { data: { ok: true } });
    expect(await wait(writer)).toMatchObject({ status: 403, message: 'The API key does not grant events:read.' });
    expect(await signal(reader)).toMatchObject({ status: 403, message: 'The API key does not grant events:write.' });
    expect((await wait(reader)).status).toBe(408);
    expect((await signal(writer)).status).toBe(200);
    // A signal nobody was waiting for is kept for the next waiter that may read events.
    expect(await wait(writer)).toMatchObject({ status: 403 });
    expect((await wait(keyWith(['events:*']))).status).toBe(200);
    // The summaries say that event names are shared between keys.
    for (const route of allRoutes().filter((entry) => entry.path.startsWith('/v1/events/'))) {
      expect(route.summary, route.path).toMatch(/namespace shared by every key/);
    }
  });

  it('drops the connection URLs of a session when it ends, and its tokens stop working', async () => {
    const creator = keyWith(['sessions:read', 'sessions:write', 'batches:read', 'batches:write']);
    const accepted = await call('POST', '/v1/sessions/async', creator, {});
    const statusUrl = `/v1/sessions/async/${accepted.body['data'].request_id}/status`;
    await waitFor(async () => (await call('GET', statusUrl, creator)).body['data'].status === 'ready', 5000, 'the session to be ready');
    const ready = (await call('GET', statusUrl, creator)).body['data'].session as Record<string, string>;
    const sessionId = String(ready['session_id']);
    const cdpToken = String(new URL(String(ready['cdp_url'])).searchParams.get('token'));
    const viewToken = String(new URL(String(ready['live_view_url'])).searchParams.get('token'));
    expect(platform.tokens.verify(cdpToken, { sessionId, scopes: ['cdp'], consume: false }).ok).toBe(true);

    const batch = await call('POST', '/v1/batch-sessions', creator, { count: 2 });
    const batchId: string = batch.body['data'].batch_id;
    const detail = () => call('GET', `/v1/batch-sessions/${batchId}`, creator);
    await waitFor(async () => (await detail()).body['data'].status === 'completed', 5000, 'the batch to complete');
    const items = (await detail()).body['data'].sessions as Array<Record<string, string>>;
    const batchToken = String(new URL(String(items[0]?.['cdp_url'])).searchParams.get('token'));
    const heldBefore = { async: heldAsyncResults(platform.engine), batch: platform.resources.batches.heldAccessCount };
    expect(heldBefore.async).toBeGreaterThanOrEqual(1);
    expect(heldBefore.batch).toBeGreaterThanOrEqual(2);

    await platform.engine.terminate(sessionId, 'requested');
    await platform.engine.terminate(String(items[0]?.['session_id']), 'requested');

    // Nothing that carries a token of the ended sessions is kept.
    expect(heldAsyncResults(platform.engine)).toBe(heldBefore.async - 1);
    expect(platform.resources.batches.heldAccessCount).toBe(heldBefore.batch - 1);
    expect(platform.resources.batches.accessOf(batchId, 0)).toBeUndefined();
    expect(platform.resources.batches.accessOf(batchId, 1)).toBeDefined();
    const after = (await detail()).body['data'].sessions as Array<Record<string, unknown>>;
    expect(after[0]?.['cdp_url']).toBeUndefined();
    expect(after[1]?.['cdp_url']).toEqual(expect.any(String));
    expect(JSON.stringify((await call('GET', statusUrl, creator)).body)).not.toContain('token=');
    // And the tokens themselves are revoked.
    for (const [token, id, scope] of [
      [cdpToken, sessionId, 'cdp'],
      [viewToken, sessionId, 'live_view'],
      [batchToken, String(items[0]?.['session_id']), 'cdp'],
    ] as const) {
      expect(platform.tokens.verify(token, { sessionId: id, scopes: [scope], consume: false }), scope).toEqual({
        ok: false,
        status: 401,
        message: 'Invalid or expired session token.',
      });
    }
    expect(platform.tokens.listLive(sessionId)).toEqual([]);
  });

  it('hands the connection URLs of a batch to its creator and to keys that could mint them', async () => {
    const creator = keyWith(['batches:read', 'batches:write']);
    const created = await call('POST', '/v1/batch-sessions', creator, { count: 2 });
    expect(created.status, created.message).toBe(200);
    const id: string = created.body['data'].batch_id;
    const detail = (key: string) => call('GET', `/v1/batch-sessions/${id}`, key);
    await waitFor(async () => (await detail(creator)).body['data'].status === 'completed', 5000, 'the batch to complete');

    const urls = async (scopes: string[] | null): Promise<Array<{ cdp: boolean; live: boolean }>> => {
      const answer = await detail(scopes === null ? creator : keyWith(scopes));
      expect(answer.status).toBe(200);
      const sessions = answer.body['data'].sessions as Array<Record<string, unknown>>;
      expect(sessions).toHaveLength(2);
      for (const session of sessions) expect(session['session_id']).toEqual(expect.any(String));
      return sessions.map((session) => ({ cdp: typeof session['cdp_url'] === 'string', live: typeof session['live_view_url'] === 'string' }));
    };
    const both = { cdp: true, live: true };
    const none = { cdp: false, live: false };
    expect(await urls(null)).toEqual([both, both]);
    // Reading batches is not access to the sessions in them.
    expect(await urls(['batches:read'])).toEqual([none, none]);
    expect(await urls(['batches:*'])).toEqual([none, none]);
    expect(await urls(['batches:read', 'sessions:read', 'sessions:write'])).toEqual([none, none]);
    expect(await urls(['batches:read', 'sessions:view'])).toEqual([none, none]);
    expect(await urls(['batches:read', 'sessions:interact'])).toEqual([{ cdp: false, live: true }, { cdp: false, live: true }]);
    expect(await urls(['batches:read', 'sessions:cdp'])).toEqual([both, both]);
    expect(await urls(['batches:read', 'sessions:control'])).toEqual([both, both]);
    expect(await urls(['*'])).toEqual([both, both]);
    // No token secret reaches a key that is shown no URL.
    expect(JSON.stringify((await detail(keyWith(['batches:read']))).body)).not.toContain('token=');
    expect(JSON.stringify((await detail(creator)).body)).toContain('token=st_');
  });

  it('hands the connection URLs of an async session to its creator and to keys that could mint them', async () => {
    const creator = keyWith(['sessions:read', 'sessions:write']);
    const accepted = await call('POST', '/v1/sessions/async', creator, {});
    expect(accepted.status).toBe(200);
    const url = `/v1/sessions/async/${accepted.body['data'].request_id}/status`;
    await waitFor(async () => (await call('GET', url, creator)).body['data'].status === 'ready', 5000, 'the session to be ready');

    const seen = async (key: string): Promise<{ cdp: boolean; live: boolean }> => {
      const answer = await call('GET', url, key);
      expect(answer.status).toBe(200);
      expect(answer.body['data'].status).toBe('ready');
      const session = answer.body['data'].session as Record<string, unknown>;
      return { cdp: typeof session['cdp_url'] === 'string', live: typeof session['live_view_url'] === 'string' };
    };
    expect(await seen(creator)).toEqual({ cdp: true, live: true });
    expect(await seen(keyWith(['sessions:read']))).toEqual({ cdp: false, live: false });
    expect(await seen(keyWith(['sessions:read', 'sessions:write']))).toEqual({ cdp: false, live: false });
    expect(await seen(keyWith(['sessions:read', 'sessions:view']))).toEqual({ cdp: false, live: false });
    expect(await seen(keyWith(['sessions:read', 'sessions:interact']))).toEqual({ cdp: false, live: true });
    expect(await seen(keyWith(['sessions:read', 'sessions:cdp']))).toEqual({ cdp: true, live: true });
    expect(await seen(keyWith(['sessions:*']))).toEqual({ cdp: true, live: true });
    expect(JSON.stringify((await call('GET', url, keyWith(['sessions:read']))).body)).not.toContain('token=');
    expect(JSON.stringify((await call('GET', url, creator)).body)).toContain('token=st_');
  });
});

// ---------------------------------------------------------------------------

/** Opens a WebSocket and reports how the server answered the upgrade. */
function upgrade(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`No answer to the upgrade of ${url}.`));
    }, 5000);
    socket.on('open', () => {
      clearTimeout(timer);
      socket.close();
      resolve({ status: 101, body: '' });
    });
    socket.on('unexpected-response', (_request, response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        clearTimeout(timer);
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    socket.on('error', () => undefined);
  });
}

describe('authorization matrix: one session cannot be reached with the credentials of another', () => {
  let platform: Platform;
  let call: ReturnType<typeof caller>;
  let a: string;
  let b: string;
  const tokens = {} as Record<TokenScope, { id: string; secret: string }>;
  const INVALID = 'Invalid or expired session token.';

  const get = async (url: string): Promise<{ status: number; message: string }> => {
    const response = await platform.app.inject({ method: 'GET', url, headers: { host: HOST } });
    let message = '';
    try {
      message = String((response.json() as Record<string, any>)['error']?.message ?? '');
    } catch {
      // The live view page is HTML.
    }
    return { status: response.statusCode, message };
  };

  beforeAll(async () => {
    ({ platform } = harness.open({ port: 0, scheduler: false, apiKeys: ['test-key', { key: 'cdp-key', scopes: ['sessions:cdp'] }] }));
    await platform.start();
    call = caller(platform);
    a = (await platform.engine.create({})).id;
    b = (await platform.engine.create({})).id;
    for (const scope of TOKEN_SCOPES) {
      const minted = platform.tokens.mint(a, scope);
      tokens[scope] = { id: minted.record.id, secret: minted.secret };
    }
  });

  it('pairs each token scope with one level of API key access', () => {
    expect(TOKEN_SCOPE_ACCESS).toEqual({ live_view_read_only: 'sessions:view', live_view: 'sessions:interact', cdp: 'sessions:cdp' });
    expect(Object.keys(TOKEN_SCOPE_ACCESS).sort()).toEqual([...TOKEN_SCOPES].sort());
  });

  it('accepts each token on its own session, for exactly the surface of its scope', async () => {
    const live = (scope: TokenScope) => get(`/live/${a}?token=${tokens[scope].secret}`);
    const gateway = (scope: TokenScope) => get(`/cdp/${a}/json/version?token=${tokens[scope].secret}`);

    expect((await live('live_view')).status).toBe(200);
    expect((await live('live_view_read_only')).status).toBe(200);
    // A DevTools token is not a live view token, and the other way round.
    expect(await live('cdp')).toEqual({ status: 403, message: 'The session token does not grant this access.' });
    expect((await gateway('cdp')).status).toBe(200);
    for (const scope of ['live_view', 'live_view_read_only'] as const) {
      expect(await gateway(scope)).toEqual({ status: 403, message: 'The session token does not grant this access.' });
    }

    expect((await upgrade(`${platform.wsUrl}/live/${a}/ws?token=${tokens.live_view.secret}`)).status).toBe(101);
    expect((await upgrade(`${platform.wsUrl}/live/${a}/ws?token=${tokens.live_view_read_only.secret}`)).status).toBe(101);
    expect((await upgrade(`${platform.wsUrl}/live/${a}/ws?token=${tokens.cdp.secret}`)).status).toBe(403);
    expect((await upgrade(`${platform.wsUrl}/cdp/${a}?token=${tokens.cdp.secret}`)).status).toBe(101);
    expect((await upgrade(`${platform.wsUrl}/cdp?token=${tokens.cdp.secret}`)).status).toBe(101);
    for (const scope of ['live_view', 'live_view_read_only'] as const) {
      expect((await upgrade(`${platform.wsUrl}/cdp/${a}?token=${tokens[scope].secret}`)).status).toBe(403);
      expect((await upgrade(`${platform.wsUrl}/cdp?token=${tokens[scope].secret}`)).status).toBe(403);
    }
  });

  it.each(TOKEN_SCOPES)('refuses a %s token of session A everywhere on session B', async (scope) => {
    const secret = tokens[scope].secret;

    // HTTP surface.
    for (const url of [
      `/live/${b}?token=${secret}`,
      `/cdp/${b}/json/version?token=${secret}`,
      `/cdp/${b}/json/list?token=${secret}`,
      `/cdp/${b}/json?token=${secret}`,
    ]) {
      expect(await get(url), url).toEqual({ status: 401, message: INVALID });
    }

    // WebSocket upgrades, over a real socket.
    for (const url of [
      `${platform.wsUrl}/live/${b}/ws?token=${secret}`,
      `${platform.wsUrl}/cdp/${b}?token=${secret}`,
      `${platform.wsUrl}/cdp?sessionId=${b}&token=${secret}`,
      `${platform.wsUrl}/cdp/${b}/devtools/browser/abc?token=${secret}`,
      `${platform.wsUrl}/cdp/${b}/devtools/page/page-1?token=${secret}`,
    ]) {
      const answer = await upgrade(url);
      expect(answer.status, url).toBe(401);
      expect(JSON.parse(answer.body), url).toEqual({ error: { code: 401, message: INVALID } });
    }

    // The checks behind those surfaces, called directly.
    expect(platform.tokens.verify(secret, { sessionId: b, scopes: TOKEN_SCOPES, consume: false })).toEqual({ ok: false, status: 401, message: INVALID });
    expect(() => platform.liveView.page(b, secret, '127.0.0.1', HOST)).toThrow(INVALID);
    for (const consume of [false, true]) {
      expect(() => platform.gateway.authorize(new URL(`ws://${HOST}/cdp/${b}?token=${secret}`), {}, '127.0.0.1', b, consume)).toThrow(INVALID);
      expect(() => platform.gateway.authorize(new URL(`ws://${HOST}/cdp?sessionId=${b}&token=${secret}`), {}, '127.0.0.1', null, consume)).toThrow(INVALID);
    }
    // A session id in the query does not override the one in the path.
    expect(await get(`/cdp/${b}/json/version?sessionId=${a}&token=${secret}`)).toEqual({ status: 401, message: INVALID });
    expect((await upgrade(`${platform.wsUrl}/cdp/${b}?sessionId=${a}&token=${secret}`)).status).toBe(401);

    // The token is not an API key, and cannot be managed through session B either.
    expect((await call('GET', `/v1/sessions/${b}`, secret)).status).toBe(401);
    expect((await call('GET', `/v1/sessions/${b}/screenshot`, secret)).status).toBe(401);
    expect((await call('GET', `/v1/sessions/${b}/tokens/${tokens[scope].id}`, 'test-key')).status).toBe(404);
    expect((await call('DELETE', `/v1/sessions/${b}/tokens/${tokens[scope].id}`, 'test-key')).status).toBe(404);
    expect((await call('DELETE', `/v1/sessions/${b}/tokens/${secret}`, 'test-key')).status).toBe(404);
    const listed = await call('GET', `/v1/sessions/${b}/tokens`, 'test-key');
    expect(JSON.stringify(listed.body)).not.toContain(tokens[scope].id);

    // Nothing above spent or damaged the token: it still works where it belongs.
    expect(platform.tokens.verify(secret, { sessionId: a, scopes: [scope], consume: false }).ok).toBe(true);
    expect(platform.gateway.connectionCount(b)).toBe(0);
    expect(platform.liveView.viewerCount(b)).toBe(0);
  });

  it('does not let a single-use token of session A be spent on session B', async () => {
    const once = platform.tokens.mint(a, 'live_view', { singleUse: true });
    expect((await upgrade(`${platform.wsUrl}/live/${b}/ws?token=${once.secret}`)).status).toBe(401);
    expect((await get(`/live/${b}?token=${once.secret}`)).status).toBe(401);
    // Still unspent: it opens session A once, and only once.
    expect((await upgrade(`${platform.wsUrl}/live/${a}/ws?token=${once.secret}`)).status).toBe(101);
    expect((await upgrade(`${platform.wsUrl}/live/${a}/ws?token=${once.secret}`)).status).toBe(401);
  });

  it('stops accepting the tokens of a session once it has ended, without touching the other session', async () => {
    const c = (await platform.engine.create({})).id;
    const ofC = platform.tokens.mint(c, 'cdp');
    const ofB = platform.tokens.mint(b, 'cdp');
    await platform.engine.terminate(c, 'requested');
    expect((await get(`/cdp/${c}/json/version?token=${ofC.secret}`)).status).toBe(401);
    expect((await get(`/cdp/${b}/json/version?token=${ofC.secret}`)).status).toBe(401);
    expect((await get(`/cdp/${b}/json/version?token=${ofB.secret}`)).status).toBe(200);
  });

  it('holds an API key to sessions:cdp on the gateway upgrade, and reads it from a header only', async () => {
    for (const key of ['test-key', 'cdp-key']) {
      expect((await upgrade(`${platform.wsUrl}/cdp/${b}`, { 'bonnie-api-key': key })).status, key).toBe(101);
      expect((await upgrade(`${platform.wsUrl}/cdp?sessionId=${b}`, { 'bonnie-api-key': key })).status, key).toBe(101);
      expect((await upgrade(`${platform.wsUrl}/cdp/${b}`, { 'anchor-api-key': key })).status, key).toBe(101);
      // A key in the URL is not a credential, on the socket or on the discovery routes, and is never repeated.
      for (const url of [`${platform.wsUrl}/cdp?sessionId=${b}&apiKey=${key}`, `${platform.wsUrl}/cdp/${b}?apiKey=${key}`, `${platform.wsUrl}/cdp/${b}?token=${key}`]) {
        const refused = await upgrade(url);
        expect(refused.status, url).toBe(401);
        expect(refused.body, url).not.toContain(key);
      }
      for (const document of ['json/version', 'json/list', 'json']) {
        const refused = await platform.app.inject({ method: 'GET', url: `/cdp/${b}/${document}?apiKey=${key}`, headers: { host: HOST } });
        expect(refused.statusCode, document).toBe(401);
        expect(refused.body, document).not.toContain(key);
        // With the key in a header the answer carries a session token of this session, never the key.
        const answer = await call('GET', `/cdp/${b}/${document}`, key);
        expect(answer.status, document).toBe(200);
        expect(JSON.stringify(answer.body), document).not.toContain(key);
      }
    }
    const described = await call('GET', `/cdp/${b}/json/version`, 'cdp-key');
    const socketUrl = new URL(String(described.body['webSocketDebuggerUrl']));
    expect([...socketUrl.searchParams.keys()]).toEqual(['token']);
    const discoveryToken = String(socketUrl.searchParams.get('token'));
    expect(discoveryToken).toMatch(/^st_/);
    // The document names the host the request was addressed to; the test server listens elsewhere.
    expect((await upgrade(`${platform.wsUrl}${socketUrl.pathname}${socketUrl.search}`)).status).toBe(101);
    // That token opens session B and nothing else.
    expect((await upgrade(`${platform.wsUrl}/cdp/${a}?token=${discoveryToken}`)).status).toBe(401);
    expect((await upgrade(`${platform.wsUrl}/live/${b}/ws?token=${discoveryToken}`)).status).toBe(403);
    for (const scopes of [['sessions:interact'], ['sessions:view'], ['sessions:read', 'sessions:write'], ['tools:use']]) {
      const { key } = platform.apiKeys.create(scopes.join('+'), scopes);
      const header = await upgrade(`${platform.wsUrl}/cdp/${b}`, { 'bonnie-api-key': key });
      expect(header.status, scopes.join()).toBe(403);
      expect(JSON.parse(header.body).error.message).toBe('The API key does not grant sessions:cdp.');
      expect((await call('GET', `/cdp/${b}/json/version`, key)).status, scopes.join()).toBe(403);
    }
    const legacy = platform.apiKeys.create('legacy', ['sessions:control']).key;
    expect((await upgrade(`${platform.wsUrl}/cdp/${b}`, { 'bonnie-api-key': legacy })).status).toBe(101);
    expect((await upgrade(`${platform.wsUrl}/cdp/${b}`)).status).toBe(401);
    expect((await upgrade(`${platform.wsUrl}/cdp/${b}`, { 'bonnie-api-key': 'nope' })).status).toBe(401);
    // The live view socket takes no API key at all.
    expect((await upgrade(`${platform.wsUrl}/live/${b}/ws`, { 'bonnie-api-key': 'test-key' })).status).toBe(401);
    expect((await upgrade(`${platform.wsUrl}/live/${b}/ws?token=test-key`)).status).toBe(401);
  });
});
