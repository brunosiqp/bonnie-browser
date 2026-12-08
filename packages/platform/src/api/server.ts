import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CdpError } from '../engine/cdp-client.js';
import { ApiError, errorBody } from '../errors.js';
import type { ApiKeyRecord } from '../store/store.js';
import { hasScope } from './auth.js';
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
  bodyLimitBytes?: number;
}

interface RouteConfig {
  definition?: RouteDefinition;
}

const keyOf = new WeakMap<FastifyRequest, ApiKeyRecord>();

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

/** Builds the Fastify application with every REST route registered. */
export function buildApiServer(context: ApiContext, options: ApiServerOptions): FastifyInstance {
  const app = Fastify({
    bodyLimit: options.bodyLimitBytes ?? 10 * 1024 * 1024,
    forceCloseConnections: true,
    // The Host header is validated explicitly; never derive anything from proxies.
    trustProxy: false,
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
  registerResourcePlugins(app, context);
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
          String(request.headers['access-control-request-headers'] ?? 'content-type, authorization, bonnie-api-key'),
        );
        reply.header('Access-Control-Max-Age', '600');
        return reply.code(204).send();
      }
    }

    const definition = (request.routeOptions.config as RouteConfig | undefined)?.definition;
    const auth = definition?.auth ?? 'key';
    if (auth !== 'key') return;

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
    if (definition?.scope && !hasScope(key.scopes, definition.scope)) {
      throw ApiError.forbidden(`The API key does not grant ${definition.scope}.`);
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

  for (const definition of context.routes) {
    for (const url of [definition.path, ...(definition.aliases ?? [])]) {
      app.route({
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
  }
  return app;
}
