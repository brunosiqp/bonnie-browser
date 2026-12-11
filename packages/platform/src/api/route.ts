import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { LlmRegistry } from '../agent/llm-registry.js';
import type { AgentService } from '../agent/service.js';
import type { CdpGateway } from '../gateway/gateway.js';
import type { IdentityService } from '../identities/service.js';
import type { TaskService } from '../tasks/service.js';
import type { SessionEngine } from '../engine/engine.js';
import type { LiveView } from '../liveview/liveview.js';
import type { RecordingService } from '../recording/service.js';
import type { ApiKeyRecord, Store } from '../store/store.js';
import type { SessionTokenService } from '../tokens/session-tokens.js';
import type { ApiKeyService, ApiScope } from './auth.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Everything a route handler can reach. */
export interface ApiContext {
  store: Store;
  engine: SessionEngine;
  tokens: SessionTokenService;
  apiKeys: ApiKeyService;
  gateway: CdpGateway;
  liveView: LiveView;
  recordings: RecordingService;
  resources: import('../resources/resources.js').Resources;
  llm: LlmRegistry;
  identities: IdentityService;
  agent: AgentService;
  tasks: TaskService;
  version: string;
  /** All registered routes, for the OpenAPI document. */
  routes: RouteDefinition[];
}

export interface RouteRequest<Q = unknown, B = unknown> {
  params: Record<string, string>;
  query: Q;
  body: B;
  /** The authenticated API key. Absent on routes that do their own authentication. */
  key: ApiKeyRecord | null;
  raw: FastifyRequest;
  reply: FastifyReply;
  /** `http://<host>` and `ws://<host>` as seen by the caller. */
  baseUrl: string;
  wsBaseUrl: string;
}

export interface RouteResponseSpec {
  /** HTTP status of the successful answer. Defaults to 200. */
  status?: number;
  description?: string;
  /** JSON body schema. */
  schema?: z.ZodType;
  /** Non-JSON bodies, e.g. `image/png`. */
  contentTypes?: string[];
}

export interface RouteDefinition<Q = unknown, B = unknown> {
  method: HttpMethod;
  /** Fastify style path, e.g. `/v1/sessions/:session_id`. */
  path: string;
  /** More paths served by the same handler (not listed in the OpenAPI document). */
  aliases?: string[];
  summary: string;
  tag: string;
  /**
   * `key` (default): API key required, `scope` enforced.
   * `none`: public. `custom`: the handler authenticates the request itself.
   */
  auth?: 'key' | 'none' | 'custom';
  /** Required on every `key` route; the server refuses to start without it. */
  scope?: ApiScope;
  /** More scopes the key must hold on every request, whatever it carries. */
  alsoRequires?: ApiScope[];
  /**
   * Scopes the handler asks for depending on the request, with the condition
   * in words. Documentation only: the handler enforces them with `requireScope`.
   */
  conditionalScopes?: Array<{ scope: ApiScope; when: string }>;
  /**
   * The body reaches the handler as the unparsed request stream (`raw.body`),
   * whatever its content type.
   */
  rawBody?: boolean;
  /** Counts against the session creation limit in addition to the general one. */
  sessionCreation?: boolean;
  /**
   * Request limit per remote address, for routes that take no API key and so
   * have no key to count against. `general` is the limit every public route
   * is under; `pairing` adds the much smaller limit on filing access requests.
   * Public routes (`auth: 'none'`) are under `general` without saying so.
   */
  perAddressLimit?: 'general' | 'pairing';
  query?: z.ZodType<Q>;
  body?: z.ZodType<B>;
  response?: RouteResponseSpec;
  /** Leave the route out of the OpenAPI document. */
  hidden?: boolean;
  handler(request: RouteRequest<Q, B>, context: ApiContext): unknown | Promise<unknown>;
}

/** Keeps the query and body types of a route definition while storing it in a plain list. */
export function defineRoute<Q, B>(definition: RouteDefinition<Q, B>): RouteDefinition {
  return definition as unknown as RouteDefinition;
}
