import type { ManagedSession, SessionEngine } from '../../engine/engine.js';
import { ApiError } from '../../errors.js';
import {
  CreateSessionTokensSchema,
  PutSessionTagsSchema,
  SessionFilterQuerySchema,
  SessionHistoryQuerySchema,
  SessionPageQuerySchema,
  TOKEN_SCOPE_ACCESS,
  TOKEN_SCOPES,
  type TokenScope,
} from '../../schema/requests.js';
import {
  AsyncSessionCreateResponseSchema,
  AsyncSessionStatusResponseSchema,
  SessionCreateResponseSchema,
  SessionDetailResponseSchema,
  SessionHistoryPageResponseSchema,
  SessionHistoryResponseSchema,
  SessionListResponseSchema,
  SessionPagesResponseSchema,
  SessionTagsMutationResponseSchema,
  SessionTagsResponseSchema,
  SessionTokenResponseSchema,
  SessionTokensCreateResponseSchema,
  SessionTokensListResponseSchema,
  SuccessResponseSchema,
} from '../../schema/responses.js';
import { SessionConfigSchema, type SessionConfig } from '../../schema/session-config.js';
import type { ApiKeyRecord, SessionRecord, SessionListFilter } from '../../store/store.js';
import { tokenMetadata, type MintedToken } from '../../tokens/session-tokens.js';
import { newId } from '../../util/ids.js';
import { requireScope } from '../auth.js';
import { defineRoute, type ApiContext, type RouteDefinition } from '../route.js';
import { SESSION_CONFIG_SCOPES, mayHoldSessionAccess, requireSessionConfigScopes } from '../session-scopes.js';

const TAG = 'Browser Sessions';
const THIRTY_DAYS_SECONDS = 30 * 24 * 3600;

export function tokenUrl(
  scope: TokenScope,
  sessionId: string,
  secret: string,
  bases: { baseUrl: string; wsBaseUrl: string },
  includeSessionId = false,
): string {
  const token = encodeURIComponent(secret);
  if (scope === 'cdp') {
    return includeSessionId
      ? `${bases.wsBaseUrl}/cdp?sessionId=${encodeURIComponent(sessionId)}&token=${token}`
      : `${bases.wsBaseUrl}/cdp?token=${token}`;
  }
  return `${bases.baseUrl}/live/${encodeURIComponent(sessionId)}?token=${token}`;
}

function publicToken(
  minted: MintedToken,
  bases: { baseUrl: string; wsBaseUrl: string },
  includeSessionId = false,
): Record<string, unknown> {
  return {
    ...tokenMetadata(minted.record),
    token: minted.secret,
    url: tokenUrl(minted.record.scope as TokenScope, minted.record.sessionId, minted.secret, bases, includeSessionId),
  };
}

/**
 * Mints the credentials returned when a session is created: the `cdp_url` and
 * `live_view_url` carry session tokens, never the API key.
 */
export function mintSessionAccess(
  context: ApiContext,
  session: ManagedSession,
  bases: { baseUrl: string; wsBaseUrl: string },
): Record<string, unknown> {
  const { settings } = session;
  const ttl =
    settings.maxDurationMs !== null ? Math.ceil(settings.maxDurationMs / 1000) + 60 : THIRTY_DAYS_SECONDS;
  const allowedIps = settings.scopedAccess ? settings.scopedAccessAllowedIps : null;
  const mint = (scope: TokenScope, singleUse = false): MintedToken =>
    context.tokens.mint(session.id, scope, { expiresInSeconds: ttl, singleUse, allowedIps });

  const cdp = mint('cdp');
  const view = mint(settings.liveViewReadOnly ? 'live_view_read_only' : 'live_view', settings.liveViewOneTimeUrl);
  const data: Record<string, unknown> = {
    id: session.id,
    cdp_url: tokenUrl('cdp', session.id, cdp.secret, bases, true),
    live_view_url: tokenUrl('live_view', session.id, view.secret, bases),
  };
  if (settings.scopedAccess) {
    const readOnly = settings.liveViewReadOnly ? view : mint('live_view_read_only');
    data['live_view_read_only_url'] = tokenUrl('live_view_read_only', session.id, readOnly.secret, bases);
    data['scoped_access_tokens'] = [...new Set([cdp, view, readOnly])].map((minted) =>
      publicToken(minted, bases, minted === cdp),
    );
  }
  return data;
}

function durationSeconds(record: SessionRecord): number {
  const end = record.endedAt ? Date.parse(record.endedAt) : Date.now();
  return Math.max(0, Math.round((end - Date.parse(record.createdAt)) / 1000));
}

function splitFilter(query: {
  tags?: string[];
  created_from?: string;
  created_to?: string;
  proxy?: boolean;
  profile_name?: string;
}): SessionListFilter {
  return {
    tags: query.tags,
    createdFrom: query.created_from,
    createdTo: query.created_to,
    proxy: query.proxy,
    profileName: query.profile_name,
  };
}

function requireRecord(context: ApiContext, id: string): SessionRecord {
  const record = context.store.getSession(id);
  if (!record) throw ApiError.notFound('Session not found.');
  return record;
}

const CONFIG_SCOPES = SESSION_CONFIG_SCOPES;

/**
 * The URLs of a session's credentials that this key may be handed: all of them
 * for the key that created the session, otherwise only what its scopes cover.
 */
export function visibleAccess(
  access: Record<string, unknown> | undefined,
  key: ApiKeyRecord | null,
  creatorKeyId: string | null | undefined,
): { cdp_url?: unknown; live_view_url?: unknown } {
  if (!access) return {};
  return {
    ...(mayHoldSessionAccess(key, creatorKeyId, 'sessions:cdp') ? { cdp_url: access['cdp_url'] } : {}),
    ...(mayHoldSessionAccess(key, creatorKeyId, 'sessions:interact') ? { live_view_url: access['live_view_url'] } : {}),
  };
}

/**
 * In-memory results of async creations; the secrets in the URLs are never
 * persisted, and they are dropped as soon as their session ends.
 */
const asyncResults = new WeakMap<SessionEngine, Map<string, Record<string, unknown>>>();

function asyncMap(context: ApiContext): Map<string, Record<string, unknown>> {
  let map = asyncResults.get(context.engine);
  if (!map) {
    const created = new Map<string, Record<string, unknown>>();
    map = created;
    asyncResults.set(context.engine, created);
    context.engine.addHooks({
      onTerminated: (session) => {
        for (const [requestId, access] of created) {
          if (access['id'] === session.id) created.delete(requestId);
        }
      },
    });
  }
  return map;
}

/** Number of async creations whose connection URLs are still held in memory. */
export function heldAsyncResults(engine: SessionEngine): number {
  return asyncResults.get(engine)?.size ?? 0;
}

function bucketStart(date: Date, granularity: 'hour' | 'day' | 'week' | 'month'): Date {
  const bucket = new Date(date);
  bucket.setUTCMinutes(0, 0, 0);
  if (granularity === 'hour') return bucket;
  bucket.setUTCHours(0);
  if (granularity === 'week') bucket.setUTCDate(bucket.getUTCDate() - ((bucket.getUTCDay() + 6) % 7));
  if (granularity === 'month') bucket.setUTCDate(1);
  return bucket;
}

export function sessionRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/v1/sessions',
      summary: 'List sessions (paginated history)',
      tag: TAG,
      scope: 'sessions:read',
      query: SessionPageQuerySchema,
      response: { schema: SessionHistoryPageResponseSchema },
      handler: ({ query }, context) => {
        let sessions = context.store.listSessions({
          ...splitFilter(query),
          statuses: query.status ? [query.status] : undefined,
          search: query.search,
        });
        const direction = query.sort_order === 'desc' ? -1 : 1;
        sessions = sessions.sort((a, b) => {
          const left =
            query.sort_by === 'session_id' ? a.id : query.sort_by === 'status' ? a.status : query.sort_by === 'duration' ? durationSeconds(a) : a.createdAt;
          const right =
            query.sort_by === 'session_id' ? b.id : query.sort_by === 'status' ? b.status : query.sort_by === 'duration' ? durationSeconds(b) : b.createdAt;
          return left < right ? -direction : left > right ? direction : 0;
        });
        const total = sessions.length;
        const start = (query.page - 1) * query.limit;
        const keyNames = new Map(context.store.listApiKeys().map((key) => [key.id, key.name]));
        return {
          data: {
            sessions: sessions.slice(start, start + query.limit).map((record) => ({
              id: record.id,
              status: record.status,
              tags: record.tags,
              headless: record.headless,
              recording: record.recording,
              used_credits: 0,
              proxy_bytes: null,
              proxy_type: record.proxy ? 'custom' : null,
              steps: null,
              duration: durationSeconds(record),
              created_at: record.createdAt,
              user_configuration: record.config,
              task_initiated: false,
              task_executions_count: 0,
              api_key_name: (record.apiKeyId && keyNames.get(record.apiKeyId)) || '',
              browser_ip: null,
              domains: null,
              driver: record.driver,
              profile_name: record.profileName,
              ended_at: record.endedAt,
              end_reason: record.endReason,
            })),
            total,
            page: query.page,
            total_pages: Math.max(1, Math.ceil(total / query.limit)),
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions',
      summary: 'Start a browser session',
      tag: TAG,
      scope: 'sessions:write',
      conditionalScopes: CONFIG_SCOPES,
      sessionCreation: true,
      body: SessionConfigSchema.optional(),
      response: { schema: SessionCreateResponseSchema },
      handler: async ({ body, key, baseUrl, wsBaseUrl, raw }, context) => {
        const config: SessionConfig = body ?? {};
        requireSessionConfigScopes(config, key);
        const session = await context.engine.create(config, { apiKeyId: key?.id ?? null, driver: config.browser?.driver });
        context.store.audit({ actor: key?.id, action: 'session.create', target: session.id, remoteAddress: raw.ip });
        return { data: mintSessionAccess(context, session, { baseUrl, wsBaseUrl }) };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/async',
      summary: 'Start a browser session without waiting for it',
      tag: TAG,
      scope: 'sessions:write',
      conditionalScopes: CONFIG_SCOPES,
      sessionCreation: true,
      body: SessionConfigSchema.optional(),
      response: { schema: AsyncSessionCreateResponseSchema },
      handler: ({ body, key, baseUrl, wsBaseUrl, raw }, context) => {
        const config: SessionConfig = body ?? {};
        requireSessionConfigScopes(config, key);
        if (config.session?.scoped_access?.active) {
          throw ApiError.badRequest('scoped_access is not accepted by async session creation; mint tokens once the session is running.');
        }
        const session = context.engine.enqueue(config, { apiKeyId: key?.id ?? null, driver: config.browser?.driver });
        const requestId = newId();
        context.store.insertAsyncRequest(requestId, session.id);
        context.store.audit({ actor: key?.id, action: 'session.create_async', target: session.id, remoteAddress: raw.ip });
        session.ready.then(
          (ready) => {
            // Nothing is minted or kept for a session that is already going away.
            if (context.engine.get(ready.id)?.phase === 'ready') {
              asyncMap(context).set(requestId, mintSessionAccess(context, ready, { baseUrl, wsBaseUrl }));
            }
            context.store.updateAsyncRequest(requestId, 'ready');
          },
          (error: unknown) => {
            const cancelled = error instanceof ApiError && error.status === 409;
            context.store.updateAsyncRequest(
              requestId,
              cancelled ? 'cancelled' : 'failed',
              error instanceof Error ? error.message : String(error),
            );
          },
        );
        return { data: { request_id: requestId, status: 'pending', session_id: null } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/async/:request_id/status',
      summary: 'Status of an async session creation',
      tag: TAG,
      scope: 'sessions:read',
      response: { schema: AsyncSessionStatusResponseSchema },
      handler: ({ params, key }, context) => {
        const request = context.store.getAsyncRequest(params['request_id'] ?? '');
        if (!request) throw ApiError.notFound('Async request not found.');
        const record = request.sessionId ? context.store.getSession(request.sessionId) : undefined;
        const live = request.sessionId ? context.engine.get(request.sessionId) : undefined;
        let status = request.status;
        if (status === 'pending' && live && live.phase !== 'queued') status = 'processing';
        if (status === 'ready' && record?.status === 'terminated') status = 'completed';
        const phase = live?.phase ?? record?.status ?? 'queued';
        const access = asyncMap(context).get(request.id);
        const data: Record<string, unknown> = {
          request_id: request.id,
          status,
          created_at: request.createdAt,
          progress: {
            current_phase: phase === 'terminated' ? (record?.readyAt ? 'ready' : 'provisioning') : phase,
          },
        };
        if (record) {
          data['session'] = {
            session_id: record.id,
            status: record.status,
            // The connection URLs go to the key that asked for the session, or to one that could mint them.
            ...(status === 'ready' ? visibleAccess(access, key, record.apiKeyId) : {}),
            ...(request.error ? { error: request.error } : {}),
            started_at: record.createdAt,
            ...(record.readyAt ? { completed_at: record.readyAt } : {}),
          };
        }
        return { data };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/sessions/all',
      summary: 'End all sessions',
      tag: TAG,
      scope: 'sessions:write',
      response: { schema: SuccessResponseSchema },
      handler: async ({ key, raw }, context) => {
        const count = await context.engine.terminateAll('requested');
        context.store.audit({ actor: key?.id, action: 'session.end_all', remoteAddress: raw.ip, detail: { count } });
        return { data: { status: 'success', count } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/all/status',
      summary: 'Status of all running sessions',
      tag: TAG,
      scope: 'sessions:read',
      query: SessionFilterQuerySchema,
      response: { schema: SessionListResponseSchema },
      handler: ({ query }, context) => {
        const items = context.store.listSessions({ ...splitFilter(query), activeOnly: true }).map((record) => ({
          session_id: record.id,
          status: record.status,
          tags: record.tags,
          created_at: record.createdAt,
        }));
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/history',
      summary: 'Session usage over time',
      tag: TAG,
      scope: 'sessions:read',
      query: SessionHistoryQuerySchema,
      response: { schema: SessionHistoryResponseSchema },
      handler: ({ query }, context) => {
        const sessions = context.store.listSessions({ createdFrom: query.from_date, createdTo: query.to_date });
        const buckets = new Map<string, { session_count: number; session_hours: number }>();
        let totalHours = 0;
        for (const record of sessions) {
          const key = bucketStart(new Date(record.createdAt), query.granularity).toISOString();
          const bucket = buckets.get(key) ?? { session_count: 0, session_hours: 0 };
          const hours = durationSeconds(record) / 3600;
          bucket.session_count += 1;
          bucket.session_hours += hours;
          totalHours += hours;
          buckets.set(key, bucket);
        }
        const requested = new Set(
          (Array.isArray(query.metrics) ? query.metrics : (query.metrics ?? 'session_count').split(','))
            .map((metric) => metric.trim())
            .filter(Boolean),
        );
        const round = (value: number): number => Math.round(value * 10_000) / 10_000;
        const points = [...buckets.entries()]
          .sort(([left], [right]) => (left < right ? -1 : 1))
          .map(([date, bucket]) => {
            const point: Record<string, unknown> = { date };
            for (const metric of requested) {
              if (metric === 'session_count') point[metric] = bucket.session_count;
              else if (metric === 'session_hours') point[metric] = round(bucket.session_hours);
              else point[metric] = 0;
            }
            return point;
          });
        const totalPages = Math.max(1, Math.ceil(points.length / query.limit));
        const start = (query.page - 1) * query.limit;
        return {
          data: points.slice(start, start + query.limit),
          summary: {
            total_sessions: sessions.length,
            total_proxy_bytes: 0,
            total_ai_steps: 0,
            total_session_hours: round(totalHours),
            total_credits_used: 0,
            total_screenshots: 0,
            total_network_bytes_total: 0,
          },
          pagination: {
            current_page: query.page,
            total_pages: totalPages,
            total_records: points.length,
            has_next: query.page < totalPages,
            has_prev: query.page > 1,
          },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id',
      summary: 'Get a session',
      tag: TAG,
      scope: 'sessions:read',
      response: { schema: SessionDetailResponseSchema },
      handler: ({ params }, context) => {
        const record = requireRecord(context, params['session_id'] ?? '');
        const live = context.engine.get(record.id);
        return {
          data: {
            session_id: record.id,
            team_id: 'local',
            duration: durationSeconds(record),
            status: record.status,
            credits_used: 0,
            configuration: record.config,
            proxy_bytes: 0,
            tokens: {},
            steps: 0,
            tags: record.tags,
            created_at: record.createdAt,
            driver: record.driver,
            headless: record.headless,
            ready_at: record.readyAt,
            ended_at: record.endedAt,
            end_reason: record.endReason,
            error: record.error,
            connections: live?.connections ?? 0,
            history: context.store.listSessionEvents(record.id).map((event) => ({
              at: event.at,
              type: event.type,
              ...(event.data ? { data: event.data } : {}),
            })),
          },
        };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/sessions/:session_id',
      summary: 'End a session',
      tag: TAG,
      scope: 'sessions:write',
      response: { schema: SuccessResponseSchema },
      handler: async ({ params, key, raw }, context) => {
        const record = requireRecord(context, params['session_id'] ?? '');
        await context.engine.terminate(record.id, 'requested');
        context.store.audit({ actor: key?.id, action: 'session.end', target: record.id, remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/tags',
      summary: 'Get session tags',
      tag: TAG,
      scope: 'sessions:read',
      response: { schema: SessionTagsResponseSchema },
      handler: ({ params }, context) => {
        const record = requireRecord(context, params['session_id'] ?? '');
        return { tags: record.tags.length ? record.tags : null };
      },
    }),

    defineRoute({
      method: 'PUT',
      path: '/v1/sessions/:session_id/tags',
      summary: 'Replace session tags',
      tag: TAG,
      scope: 'sessions:write',
      body: PutSessionTagsSchema,
      response: { schema: SessionTagsMutationResponseSchema },
      handler: ({ params, body }, context) => {
        const record = requireRecord(context, params['session_id'] ?? '');
        context.engine.setTags(record.id, body.tags);
        return { success: true, message: 'Session tags updated.' };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/sessions/:session_id/tags',
      summary: 'Clear session tags',
      tag: TAG,
      scope: 'sessions:write',
      response: { schema: SessionTagsMutationResponseSchema },
      handler: ({ params }, context) => {
        const record = requireRecord(context, params['session_id'] ?? '');
        context.engine.setTags(record.id, []);
        return { success: true, message: 'Session tags deleted.' };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/pages',
      summary: 'List the pages of a session',
      tag: TAG,
      // Titles and addresses of the open pages are what the session shows.
      scope: 'sessions:view',
      response: { schema: SessionPagesResponseSchema },
      handler: async ({ params, baseUrl }, context) => {
        const session = context.engine.requireReady(params['session_id'] ?? '');
        const items = (await session.controller.refreshPages()).map((page) => ({
          id: page.targetId,
          title: page.title,
          url: page.url,
          // The live view needs a `?token=` from the tokens endpoint.
          frontend_url: `${baseUrl}/live/${encodeURIComponent(session.id)}`,
        }));
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:session_id/tokens',
      summary: 'Mint session tokens',
      tag: TAG,
      scope: 'sessions:write',
      conditionalScopes: TOKEN_SCOPES.map((scope) => ({
        scope: TOKEN_SCOPE_ACCESS[scope],
        when: `a \`${scope}\` token is minted for a session another key created`,
      })),
      body: CreateSessionTokensSchema.optional(),
      response: { schema: SessionTokensCreateResponseSchema },
      handler: ({ params, body, key, raw, baseUrl, wsBaseUrl }, context) => {
        const sessionId = params['session_id'] ?? '';
        const scopes: TokenScope[] = body?.scopes?.length ? [...new Set(body.scopes)] : [...TOKEN_SCOPES];
        // A token is that much access to the session: the key that created the
        // session already has it, any other key needs the matching scope.
        const creator = context.store.getSession(sessionId)?.apiKeyId;
        if (!key || !creator || creator !== key.id) {
          for (const scope of scopes) requireScope(key, TOKEN_SCOPE_ACCESS[scope]);
        }
        const session = context.engine.requireReady(sessionId);
        const bases = { baseUrl, wsBaseUrl };
        const data: Record<string, unknown> = {};
        const tokens: Array<Record<string, unknown>> = [];
        for (const scope of scopes) {
          const minted = context.tokens.mint(session.id, scope, {
            expiresInSeconds: body?.expires_in,
            singleUse: body?.single_use,
            allowedIps: body?.allowed_ips ?? null,
          });
          const entry = publicToken(minted, bases);
          tokens.push(entry);
          data[`${scope}_url`] = entry['url'];
        }
        if (body?.allowed_ips) data['allowed_ips'] = body.allowed_ips;
        data['tokens'] = tokens;
        context.store.audit({
          actor: key?.id,
          action: 'session.tokens.mint',
          target: session.id,
          remoteAddress: raw.ip,
          detail: { scopes },
        });
        return { data };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/tokens',
      summary: 'List live session tokens',
      tag: TAG,
      scope: 'sessions:read',
      response: { schema: SessionTokensListResponseSchema },
      handler: ({ params }, context) => {
        const session = context.engine.requireReady(params['session_id'] ?? '');
        return { data: { tokens: context.tokens.listLive(session.id).map(tokenMetadata) } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/tokens/:token_id',
      summary: 'Get a session token',
      tag: TAG,
      scope: 'sessions:read',
      response: { schema: SessionTokenResponseSchema },
      handler: ({ params }, context) => {
        const session = context.engine.requireReady(params['session_id'] ?? '');
        const token = context.tokens.getLive(session.id, params['token_id'] ?? '');
        if (!token) throw ApiError.notFound('Token not found.');
        return { data: tokenMetadata(token) };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/sessions/:session_id/tokens/:token_id',
      summary: 'Revoke a session token',
      tag: TAG,
      scope: 'sessions:write',
      response: { schema: SuccessResponseSchema },
      handler: ({ params, key, raw }, context) => {
        const record = requireRecord(context, params['session_id'] ?? '');
        if (!context.tokens.revoke(record.id, params['token_id'] ?? '')) throw ApiError.notFound('Token not found.');
        context.store.audit({
          actor: key?.id,
          action: 'session.tokens.revoke',
          target: record.id,
          remoteAddress: raw.ip,
        });
        return { data: { status: 'success' } };
      },
    }),
  ];
}
