import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CdpError } from '../engine/cdp-client.js';
import { ApiError, errorBody } from '../errors.js';
import type { ApiKeyRecord } from '../store/store.js';
import { normalizeAddress } from '../tokens/session-tokens.js';
import { API_SCOPES, BUILTIN_KEY_HEADER_ALIASES, PRIMARY_KEY_HEADER, hasScope } from './auth.js';
import { checkRequestOrigin, isHostAllowed, type OriginPolicy } from './guards.js';
import type { RateLimiter } from './rate-limit.js';
import type { ApiContext, RouteDefinition } from './route.js';
import { agentRoutes } from './routes/agent.js';
import { controlRoutes } from './routes/control.js';
import { identityRoutes } from './routes/identities.js';
import { profileRoutes } from './routes/profiles.js';
import { recordingRoutes } from './routes/recordings.js';
import { sessionRoutes } from './routes/sessions.js';
import { systemRoutes } from './routes/system.js';
import { taskRoutes } from './routes/tasks.js';
import { toolRoutes } from './routes/tools.js';
import { registerResourcePlugins, resourceRoutes } from '../resources/routes.js';

export interface ApiServerOptions {
  originPolicy: OriginPolicy;
  /** General request limit per API key. */
  requestLimiter: RateLimiter;
  /** Session creation limit per API key. */
  sessionLimiter: RateLimiter;
  /** Request limit per remote address on the routes that take no API key. */
  publicLimiter?: RateLimiter;
  /** Limit per remote address on filing agent access requests. */
  pairingLimiter?: RateLimiter;
  bodyLimitBytes?: number;
}

interface RouteConfig {
  definition?: RouteDefinition;
}

const keyOf = new WeakMap<FastifyRequest, ApiKeyRecord>();

/** Answer to a preflight that names no headers. */
export const DEFAULT_CORS_HEADERS = ['content-type', 'authorization', PRIMARY_KEY_HEADER, ...BUILTIN_KEY_HEADER_ALIASES].join(', ');

export function allRoutes(): RouteDefinition[] {
  return [
    ...systemRoutes(),
    ...sessionRoutes(),
    ...controlRoutes(),
    ...recordingRoutes(),
    ...toolRoutes(),
    ...profileRoutes(),
    ...resourceRoutes(),
    ...identityRoutes(),
    ...agentRoutes(),
    ...taskRoutes(),
  ];
}

function describeIssues(error: z.ZodError, where: string): string {
  const details = error.issues
    .slice(0, 8)
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
  return `Invalid ${where}: ${details}`;
}

function parseInput<T>(schema: z.ZodType<T> | undefined, value: unknown, where: string): T {
  if (!schema) return value as T;
  const result = schema.safeParse(value ?? undefined);
  if (!result.success) throw ApiError.badRequest(describeIssues(result.error, where));
  return result.data;
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ApiError) {
    if (error.headers) reply.headers(error.headers);
    if (error.retryAfter !== undefined) reply.header('Retry-After', String(error.retryAfter));
    return reply.code(error.status).send(errorBody(error.status, error.message));
  }
  if (error instanceof z.ZodError) {
    return reply.code(400).send(errorBody(400, describeIssues(error, 'request')));
  }
  if (error instanceof CdpError) {
    return reply.code(500).send(errorBody(500, `Browser command failed: ${error.message}`));
  }
  const status = (error as FastifyError | undefined)?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.code(status).send(errorBody(status, (error as Error).message));
  }
  return reply.code(500).send(errorBody(500, 'Internal server error.'));
}

const routeLabel = (definition: RouteDefinition): string => `${definition.method} ${definition.path}`;

/**
 * Deny by default: a route that authenticates with an API key must say which
 * scope it needs, and may only name scopes that exist. Throws otherwise, so a
 * route added without a scope stops the platform from starting.
 */
export function assertRouteScopes(routes: readonly RouteDefinition[]): void {
  const known: readonly string[] = API_SCOPES;
  for (const definition of routes) {
    const auth = definition.auth ?? 'key';
    const declared = [
      ...(definition.scope ? [definition.scope] : []),
      ...(definition.alsoRequires ?? []),
      ...(definition.conditionalScopes ?? []).map((entry) => entry.scope),
    ];
    const unknown = declared.find((scope) => !known.includes(scope));
    if (unknown !== undefined) throw new Error(`Route ${routeLabel(definition)} names an unknown scope: ${unknown}.`);
    if (auth === 'key' && !definition.scope) {
      throw new Error(`Route ${routeLabel(definition)} declares no scope. Every route that takes an API key needs one.`);
    }
    if (auth !== 'key' && (definition.scope || definition.alsoRequires?.length)) {
      throw new Error(`Route ${routeLabel(definition)} declares a scope but does not authenticate with an API key.`);
    }
    if (auth === 'key' && definition.perAddressLimit) {
      throw new Error(`Route ${routeLabel(definition)} takes an API key and is limited per key, not per address.`);
    }
  }
}

const withoutTrailingSlash = (url: string): string => (url.length > 1 && url.endsWith('/') ? url.slice(0, -1) : url);

/** Builds the Fastify application with every REST route registered. */
export function buildApiServer(context: ApiContext, options: ApiServerOptions): FastifyInstance {
  assertRouteScopes(context.routes);
  const app = Fastify({
    bodyLimit: options.bodyLimitBytes ?? 10 * 1024 * 1024,
    forceCloseConnections: true,
    // The Host header is validated explicitly; never derive anything from proxies.
    trustProxy: false,
    // `/v1/sessions/` is `/v1/sessions`, for every route.
    routerOptions: { ignoreTrailingSlash: true },
  });

  // Clients often send `Content-Type: application/json` with an empty body.
  app.removeAllContentTypeParsers();
  const parseJson = (_request: FastifyRequest, body: string | Buffer, done: (error: Error | null, value?: unknown) => void): void => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(ApiError.badRequest('The request body is not valid JSON.'));
    }
  };
  app.addContentTypeParser('application/json', { parseAs: 'string' }, parseJson);
  app.addContentTypeParser('*', { parseAs: 'string' }, parseJson);
  registerResourcePlugins(app);
  // Single-file uploads reach their handler as the raw bytes; multipart bodies are streamed.
  const keepBytes = (_request: FastifyRequest, body: string | Buffer, done: (error: Error | null, value?: unknown) => void): void =>
    done(null, body);
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, keepBytes);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    const origin = checkRequestOrigin(request.headers, options.originPolicy);
    if (!origin.ok) throw ApiError.forbidden(origin.message);

    // Cross-origin callers are only ever the explicitly allowed origins.
    const originHeader = request.headers.origin;
    if (originHeader) {
      reply.header('Access-Control-Allow-Origin', originHeader);
      reply.header('Vary', 'Origin');
      if (request.method === 'OPTIONS' && request.headers['access-control-request-method']) {
        reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
        reply.header(
          'Access-Control-Allow-Headers',
          String(request.headers['access-control-request-headers'] ?? DEFAULT_CORS_HEADERS),
        );
        reply.header('Access-Control-Max-Age', '600');
        return reply.code(204).send();
      }
    }

    const definition = (request.routeOptions.config as RouteConfig | undefined)?.definition;
    const auth = definition?.auth ?? 'key';
    if (auth !== 'key') {
      // No key to count against: these are limited by where the request comes from.
      const limit = definition?.perAddressLimit ?? (auth === 'none' ? 'general' : undefined);
      if (limit) {
        const address = normalizeAddress(request.ip) || 'unknown';
        const limiters = [options.publicLimiter, limit === 'pairing' ? options.pairingLimiter : undefined];
        for (const limiter of limiters) {
          if (!limiter) continue;
          const decision = limiter.take(address);
          if (!decision.allowed) {
            throw ApiError.rateLimited('Rate limit exceeded.', decision.resetSeconds, limiter.headers(decision));
          }
        }
      }
      return;
    }

    const key = context.apiKeys.authenticateHeaders(request.headers);
    if (!key) throw ApiError.unauthorized('Missing or invalid API key.');
    keyOf.set(request, key);

    const decision = options.requestLimiter.take(key.id);
    if (!decision.allowed) {
      throw ApiError.rateLimited(
        'Rate limit exceeded.',
        decision.resetSeconds,
        options.requestLimiter.headers(decision),
      );
    }
    // An unknown path falls through to the 404 answer; anything that is routed needs a scope.
    if (!request.is404) {
      if (!definition?.scope) throw ApiError.forbidden('This route declares no scope and cannot be called with an API key.');
      for (const scope of [definition.scope, ...(definition.alsoRequires ?? [])]) {
        if (!hasScope(key.scopes, scope)) throw ApiError.forbidden(`The API key does not grant ${scope}.`);
      }
    }
    if (definition?.sessionCreation) {
      const creation = options.sessionLimiter.take(key.id);
      reply.headers(options.sessionLimiter.headers(creation));
      if (!creation.allowed) {
        throw ApiError.rateLimited(
          'Session creation rate limit exceeded.',
          creation.resetSeconds,
          options.sessionLimiter.headers(creation),
        );
      }
    }
    context.store.touchApiKey(key.id);
  });

  app.setErrorHandler((error, _request, reply) => sendError(reply, error));
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send(errorBody(404, `Route ${request.method} ${request.url.split('?')[0]} not found.`)),
  );

  const register = (target: FastifyInstance, definition: RouteDefinition): void => {
    // With trailing slashes ignored, `/x` and `/x/` are one route.
    const urls = new Set([definition.path, ...(definition.aliases ?? [])].map(withoutTrailingSlash));
    for (const url of urls) {
      target.route({
        method: definition.method,
        url,
        config: { definition } satisfies RouteConfig,
        handler: async (request, reply) => {
          const host = request.headers.host ?? '';
          const safeHost = isHostAllowed(host, options.originPolicy) ? host : '127.0.0.1';
          return definition.handler(
            {
              params: (request.params ?? {}) as Record<string, string>,
              query: parseInput(definition.query, request.query, 'query'),
              body: parseInput(definition.body, request.body, 'body'),
              key: keyOf.get(request) ?? null,
              raw: request,
              reply,
              baseUrl: `http://${safeHost}`,
              wsBaseUrl: `ws://${safeHost}`,
            },
            context,
          );
        },
      });
    }
  };

  for (const definition of context.routes) {
    if (!definition.rawBody) register(app, definition);
  }
  // Routes that read the request stream themselves live in a scope of their own,
  // where no content type parser touches the body.
  const streamed = context.routes.filter((definition) => definition.rawBody);
  if (streamed.length > 0) {
    void app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
      for (const definition of streamed) register(scope, definition);
    });
  }
  return app;
}
