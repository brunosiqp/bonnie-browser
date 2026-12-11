import { HealthResponseSchema } from '../../schema/responses.js';
import { buildOpenApiDocument } from '../openapi.js';
import { defineRoute, type ApiContext, type RouteDefinition, type RouteRequest } from '../route.js';

function gatewayAccess(request: RouteRequest, context: ApiContext) {
  const url = new URL(request.raw.url, request.baseUrl);
  return context.gateway.authorize(url, request.raw.headers, request.raw.ip, request.params['session_id'] ?? null, false);
}

export function systemRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/health',
      summary: 'Liveness probe',
      tag: 'System',
      auth: 'none',
      response: { schema: HealthResponseSchema },
      handler: (_request, context) => ({ status: 'ok', version: context.version }),
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/openapi.json',
      summary: 'OpenAPI 3.1 description of this API',
      tag: 'System',
      scope: 'system:read',
      handler: ({ baseUrl }, context) =>
        buildOpenApiDocument(context.routes, { version: context.version, serverUrl: baseUrl }),
    }),

    defineRoute({
      method: 'GET',
      path: '/live/:session_id',
      summary: 'Live view page (authenticated with a session token in `?token=`)',
      tag: 'Live View',
      auth: 'custom',
      response: { contentTypes: ['text/html'] },
      handler: ({ params, raw, reply }, context) => {
        const url = new URL(raw.url, 'http://localhost');
        const page = context.liveView.page(
          params['session_id'] ?? '',
          url.searchParams.get('token'),
          raw.ip,
          raw.headers.host ?? '',
        );
        return reply.headers(page.headers).send(page.html);
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/cdp/:session_id/json/version',
      summary: 'DevTools version document of a session, routed through the gateway (a `cdp` session token, or an API key with `sessions:cdp`)',
      tag: 'CDP Gateway',
      auth: 'custom',
      handler: async (request, context) => {
        const document = await context.gateway.describeVersion(gatewayAccess(request, context), request.wsBaseUrl);
        // The document carries a credential in its WebSocket URL.
        return request.reply.header('Cache-Control', 'no-store').send(document);
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/cdp/:session_id/json/list',
      aliases: ['/cdp/:session_id/json'],
      summary: 'DevTools target list of a session, routed through the gateway (a `cdp` session token, or an API key with `sessions:cdp`)',
      tag: 'CDP Gateway',
      auth: 'custom',
      handler: async (request, context) => {
        const targets = await context.gateway.describeTargets(gatewayAccess(request, context), request.wsBaseUrl);
        return request.reply.header('Cache-Control', 'no-store').send(targets);
      },
    }),
  ];
}
