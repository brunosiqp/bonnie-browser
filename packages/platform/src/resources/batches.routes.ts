import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import { mintSessionAccess, visibleAccess } from '../api/routes/sessions.js';
import { SESSION_CONFIG_SCOPES, requireSessionConfigScopes } from '../api/session-scopes.js';
import { ApiError } from '../errors.js';
import { SessionConfigSchema } from '../schema/session-config.js';
import type { BatchRecord } from './batches.js';
import { isoDate, pageLimit } from './route-helpers.js';

const TAG = 'Batch Sessions';
const STATUS = z.enum(['pending', 'processing', 'completed', 'failed', 'cancelled']);

const CreateBatchSchema = z.object({
  count: z.number().int().min(1),
  configuration: SessionConfigSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const ListBatchQuerySchema = z.object({
  status: STATUS.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: pageLimit(100, 20),
  created_after: isoDate.optional(),
  created_before: isoDate.optional(),
});

const RetryBatchSchema = z.object({
  retry_failed_only: z.boolean().default(true),
  max_retries: z.number().int().min(1).max(3).default(1),
});

const BatchSummarySchema = z.object({
  batch_id: z.string(),
  status: STATUS,
  total_requests: z.number().int(),
  completed_requests: z.number().int(),
  failed_requests: z.number().int(),
  created_at: z.string(),
  actual_completion_time: z.string().nullable(),
});

const BatchDetailSchema = BatchSummarySchema.extend({
  processing_requests: z.number().int(),
  pending_requests: z.number().int(),
  cancelled_requests: z.number().int(),
  error: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  sessions: z.array(
    z.object({
      item_index: z.number().int(),
      session_id: z.string().nullable(),
      status: STATUS,
      cdp_url: z.string().optional(),
      live_view_url: z.string().optional(),
      error: z.string().nullable(),
      retry_count: z.number().int(),
      started_at: z.string().nullable(),
      completed_at: z.string().nullable(),
      metadata: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
  progress: z.object({
    percentage: z.number(),
    current_phase: z.enum(['queued', 'provisioning', 'configuring', 'ready']),
  }),
});

export function batchRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/v1/batch-sessions',
      summary: 'List session batches',
      tag: TAG,
      scope: 'batches:read',
      query: ListBatchQuerySchema,
      response: {
        schema: z.object({
          data: z.object({
            batches: z.array(BatchSummarySchema),
            pagination: z.object({
              current_page: z.number().int(),
              total_pages: z.number().int(),
              total_records: z.number().int(),
              has_next: z.boolean(),
              has_prev: z.boolean(),
            }),
          }),
        }),
      },
      handler: ({ query }, { resources }) => {
        const { items, total } = resources.batches.list({
          status: query.status,
          createdAfter: query.created_after,
          createdBefore: query.created_before,
          page: query.page,
          limit: query.limit,
        });
        const totalPages = Math.max(1, Math.ceil(total / query.limit));
        const summary = (record: BatchRecord): Record<string, unknown> => {
          const counts = resources.batches.counts(record.id);
          return {
            batch_id: record.id,
            status: record.status,
            total_requests: record.total,
            completed_requests: counts.completed,
            failed_requests: counts.failed,
            created_at: record.createdAt,
            actual_completion_time: record.completedAt,
          };
        };
        return {
          data: {
            batches: items.map(summary),
            pagination: {
              current_page: query.page,
              total_pages: totalPages,
              total_records: total,
              has_next: query.page < totalPages,
              has_prev: query.page > 1,
            },
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/batch-sessions',
      summary: 'Start a batch of sessions that share one configuration',
      tag: TAG,
      scope: 'batches:write',
      conditionalScopes: SESSION_CONFIG_SCOPES,
      sessionCreation: true,
      body: CreateBatchSchema,
      response: {
        schema: z.object({
          data: z.object({ batch_id: z.string(), status: STATUS, total_requests: z.number().int(), created_at: z.string() }),
        }),
      },
      handler: ({ body, key, raw, baseUrl, wsBaseUrl }, context) => {
        const config = body.configuration ?? {};
        // Every session of the batch uses what the configuration names.
        requireSessionConfigScopes(config, key);
        if (config.session?.scoped_access?.active) {
          throw ApiError.badRequest('scoped_access is not accepted by batch creation; mint tokens once the sessions are running.');
        }
        const record = context.resources.batches.create({
          count: body.count,
          config,
          metadata: body.metadata,
          apiKeyId: key?.id ?? null,
          mint: (session) => mintSessionAccess(context, session, { baseUrl, wsBaseUrl }),
        });
        context.store.audit({
          actor: key?.id,
          action: 'batch.create',
          target: record.id,
          remoteAddress: raw.ip,
          detail: { count: body.count },
        });
        return {
          data: { batch_id: record.id, status: record.status, total_requests: record.total, created_at: record.createdAt },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/batch-sessions/:batch_id',
      summary: 'Status of a batch and of each of its sessions',
      tag: TAG,
      scope: 'batches:read',
      response: { schema: z.object({ data: BatchDetailSchema }) },
      handler: ({ params, key }, { resources }) => {
        const { batches } = resources;
        const record = batches.get(params['batch_id'] ?? '');
        const counts = batches.counts(record.id);
        const finished = counts.completed + counts.failed + counts.cancelled;
        return {
          data: {
            batch_id: record.id,
            status: record.status,
            total_requests: record.total,
            completed_requests: counts.completed,
            failed_requests: counts.failed,
            processing_requests: counts.processing,
            pending_requests: counts.pending,
            cancelled_requests: counts.cancelled,
            created_at: record.createdAt,
            actual_completion_time: record.completedAt,
            error: record.error,
            metadata: record.metadata,
            sessions: batches.items(record.id).map((item) => {
              const access = item.status === 'completed' ? batches.accessOf(record.id, item.index) : undefined;
              return {
                item_index: item.index,
                session_id: item.sessionId,
                status: item.status,
                // The connection URLs go to the key that created the batch, or to one that could mint them.
                ...visibleAccess(access, key, record.apiKeyId),
                error: item.error,
                retry_count: item.retryCount,
                started_at: item.startedAt,
                completed_at: item.completedAt,
                metadata: record.metadata,
              };
            }),
            progress: {
              percentage: record.total ? Math.round((finished / record.total) * 10_000) / 100 : 100,
              current_phase: batches.phase(record.id),
            },
          },
        };
      },
    }),

    defineRoute({
      method: 'PATCH',
      path: '/v1/batch-sessions/:batch_id',
      summary: 'Cancel a batch',
      tag: TAG,
      scope: 'batches:write',
      body: z.object({ status: z.literal('cancelled') }),
      response: {
        schema: z.object({
          data: z.object({
            batch_id: z.string(),
            status: z.literal('cancelled'),
            cancelled_sessions: z.number().int(),
            message: z.string(),
          }),
        }),
      },
      handler: ({ params, key, raw }, { resources, store }) => {
        const id = params['batch_id'] ?? '';
        const cancelled = resources.batches.cancel(id);
        store.audit({ actor: key?.id, action: 'batch.cancel', target: id, remoteAddress: raw.ip });
        return {
          data: { batch_id: id, status: 'cancelled', cancelled_sessions: cancelled, message: 'Batch cancelled.' },
        };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/batch-sessions/:batch_id',
      summary: 'End every session of a batch and delete it',
      tag: TAG,
      scope: 'batches:write',
      response: {
        schema: z.object({
          data: z.object({
            batch_id: z.string(),
            deleted_sessions: z.number().int(),
            failed_deletions: z.number().int(),
            errors: z.array(z.object({ session_id: z.string(), error: z.string() })).optional(),
            message: z.string(),
          }),
        }),
      },
      handler: async ({ params, key, raw }, { resources, store }) => {
        const id = params['batch_id'] ?? '';
        const result = await resources.batches.remove(id);
        store.audit({ actor: key?.id, action: 'batch.delete', target: id, remoteAddress: raw.ip });
        return {
          data: {
            batch_id: id,
            deleted_sessions: result.deleted,
            failed_deletions: result.failures.length,
            ...(result.failures.length ? { errors: result.failures } : {}),
            message: 'Batch deleted.',
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/batch-sessions/:batch_id/retry',
      summary: 'Retry the failed sessions of a batch',
      tag: TAG,
      scope: 'batches:write',
      conditionalScopes: SESSION_CONFIG_SCOPES,
      sessionCreation: true,
      body: RetryBatchSchema.optional(),
      response: {
        schema: z.object({
          data: z.object({ batch_id: z.string(), status: STATUS, retried_sessions: z.number().int(), message: z.string() }),
        }),
      },
      handler: ({ params, body, key, raw, baseUrl, wsBaseUrl }, context) => {
        const id = params['batch_id'] ?? '';
        // The retry starts sessions with the stored configuration, for the key that asks now.
        requireSessionConfigScopes(context.resources.batches.configOf(id), key);
        const retried = context.resources.batches.retry(id, {
          retryFailedOnly: body?.retry_failed_only ?? true,
          maxRetries: body?.max_retries ?? 1,
          apiKeyId: key?.id ?? null,
          mint: (session) => mintSessionAccess(context, session, { baseUrl, wsBaseUrl }),
        });
        context.store.audit({ actor: key?.id, action: 'batch.retry', target: id, remoteAddress: raw.ip });
        return {
          data: { batch_id: id, status: 'processing', retried_sessions: retried, message: 'Retry started.' },
        };
      },
    }),
  ];
}
