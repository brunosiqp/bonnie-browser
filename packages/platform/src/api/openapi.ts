import { z } from 'zod';
import { SessionConfigSchema } from '../schema/session-config.js';
import { ErrorResponseSchema } from '../schema/responses.js';
import { API_SCOPES, LEGACY_SCOPES, PRIMARY_KEY_HEADER } from './auth.js';
import type { RouteDefinition } from './route.js';

type JsonObject = Record<string, unknown>;

function toJsonSchema(schema: z.ZodType): JsonObject {
  try {
    const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as JsonObject;
    delete json['$schema'];
    return json;
  } catch {
    return {};
  }
}

/** `/v1/sessions/:session_id` → `/v1/sessions/{session_id}` */
export function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function pathParameters(path: string): JsonObject[] {
  return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => ({
    name: match[1],
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
}

function queryParameters(schema: z.ZodType | undefined): JsonObject[] {
  if (!schema) return [];
  const json = toJsonSchema(schema);
  const properties = (json['properties'] ?? {}) as Record<string, JsonObject>;
  const required = new Set((json['required'] as string[] | undefined) ?? []);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: 'query',
    required: required.has(name),
    schema: property,
  }));
}

const ERROR_REF = { $ref: '#/components/schemas/ErrorResponse' };

function errorResponse(description: string, headers?: JsonObject): JsonObject {
  return {
    description,
    ...(headers ? { headers } : {}),
    content: { 'application/json': { schema: ERROR_REF } },
  };
}

/** Builds the OpenAPI 3.1 document from the registered routes and their zod schemas. */
export function buildOpenApiDocument(routes: RouteDefinition[], info: { version: string; serverUrl: string }): JsonObject {
  const paths: Record<string, JsonObject> = {};
  const tags = new Set<string>();

  for (const route of routes) {
    if (route.hidden) continue;
    tags.add(route.tag);
    const auth = route.auth ?? 'key';
    const operation: JsonObject = {
      summary: route.summary,
      tags: [route.tag],
      operationId: `${route.method.toLowerCase()}${toOpenApiPath(route.path)
        .replace(/[{}]/g, '')
        .replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ? next.toUpperCase() : ''))}`,
      security: auth === 'key' ? [{ api_key_header: [] }, { bearer: [] }] : [],
    };
    const required = [...(route.scope ? [route.scope] : []), ...(route.alsoRequires ?? [])];
    const conditional = route.conditionalScopes ?? [];
    if (route.scope) operation['x-required-scope'] = route.scope;
    if (required.length > 1) operation['x-required-scopes'] = required;
    if (conditional.length) operation['x-conditional-scopes'] = conditional.map((entry) => ({ scope: entry.scope, when: entry.when }));
    const access: string[] = [];
    if (required.length) {
      access.push(`Requires the ${required.map((scope) => `\`${scope}\``).join(' and ')} scope${required.length > 1 ? 's' : ''}.`);
    }
    for (const entry of conditional) access.push(`Also requires \`${entry.scope}\` when ${entry.when}.`);
    if (access.length) operation['description'] = access.join(' ');
    const parameters = [...pathParameters(route.path), ...queryParameters(route.query)];
    if (parameters.length) operation['parameters'] = parameters;
    if (route.body) {
      const schema = toJsonSchema(route.body);
      const bodyRequired = Array.isArray(schema['required']) && (schema['required'] as unknown[]).length > 0;
      operation['requestBody'] = { required: bodyRequired, content: { 'application/json': { schema } } };
    }

    const success: JsonObject = { description: route.response?.description ?? 'Success.' };
    const content: Record<string, JsonObject> = {};
    if (route.response?.schema) content['application/json'] = { schema: toJsonSchema(route.response.schema) };
    for (const type of route.response?.contentTypes ?? []) {
      content[type] = { schema: type.startsWith('text/') ? { type: 'string' } : { type: 'string', format: 'binary' } };
    }
    if (Object.keys(content).length) success['content'] = content;

    const responses: Record<string, JsonObject> = { [String(route.response?.status ?? 200)]: success };
    if (route.body || route.query) responses['400'] = errorResponse('Invalid request.');
    if (auth === 'key') {
      responses['401'] = errorResponse('Missing or invalid API key.');
      responses['403'] = errorResponse(
        `Host or origin not allowed, or the API key lacks ${required.length > 1 ? 'one of the required scopes' : 'the required scope'}` +
          ` (${[...required, ...conditional.map((entry) => entry.scope)].map((scope) => `\`${scope}\``).join(', ')}).`,
      );
    } else if (auth === 'custom') {
      responses['401'] = errorResponse('Missing or invalid credential.');
      responses['403'] = errorResponse('Host or origin not allowed, or the credential does not grant this access.');
    } else {
      responses['403'] = errorResponse('Host or origin not allowed.');
    }
    if (route.path.includes(':')) responses['404'] = errorResponse('Not found.');
    if (auth === 'key') {
      responses['429'] = errorResponse(
        route.sessionCreation
          ? 'Rate limited (with `Retry-After`), or the concurrent session limit was reached (without `Retry-After`).'
          : 'Rate limited.',
        {
          'Retry-After': {
            description: 'Seconds until the rate limit window resets. Absent for concurrency limits.',
            schema: { type: 'integer' },
          },
          RateLimit: { schema: { type: 'string' } },
          'RateLimit-Policy': { schema: { type: 'string' } },
        },
      );
    }
    responses['500'] = errorResponse('Internal error.');
    operation['responses'] = responses;

    const key = toOpenApiPath(route.path);
    paths[key] = { ...(paths[key] ?? {}), [route.method.toLowerCase()]: operation };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Bonnie Platform API',
      version: info.version,
      description:
        'Local automation platform of Bonnie Browser: browser sessions, low-level input control, tools, profiles, ' +
        'recordings, a CDP gateway and a live view.',
      license: { name: 'Apache-2.0' },
    },
    servers: [{ url: info.serverUrl }],
    tags: [...tags].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        api_key_header: { type: 'apiKey', in: 'header', name: PRIMARY_KEY_HEADER },
        bearer: { type: 'http', scheme: 'bearer' },
      },
      schemas: {
        ErrorResponse: toJsonSchema(ErrorResponseSchema),
        SessionConfig: toJsonSchema(SessionConfigSchema),
      },
    },
    'x-api-key-scopes': [...API_SCOPES, '*'],
    // Still honoured on keys issued by 1.0.0; no route asks for them.
    'x-legacy-api-key-scopes': [...LEGACY_SCOPES],
  };
}
