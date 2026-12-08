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
      aliases: ['/cdp/:session_id/json/version/'],
      summary: 'DevTools version document of a session, routed through the gateway',
      tag: 'CDP Gateway',
      auth: 'custom',
      handler: (request, context) =>
        context.gateway.describeVersion(gatewayAccess(request, context), request.wsBaseUrl),
    }),

    defineRoute({
      method: 'GET',
      path: '/cdp/:session_id/json/list',
      aliases: ['/cdp/:session_id/json/list/', '/cdp/:session_id/json', '/cdp/:session_id/json/'],
      summary: 'DevTools target list of a session, routed through the gateway',
      tag: 'CDP Gateway',
      auth: 'custom',
      handler: (request, context) =>
        context.gateway.describeTargets(gatewayAccess(request, context), request.wsBaseUrl),
    }),
  ];
}
