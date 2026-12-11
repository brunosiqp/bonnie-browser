import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import { SuccessResponseSchema } from '../schema/responses.js';
import { isoDate, pageLimit, queryFlag } from './route-helpers.js';
import { LOCAL_PROJECT_ID, type WebhookDeliveryRecord, type WebhookRecord } from './webhooks.js';
import { ApiError } from '../errors.js';

const TAG = 'Webhooks';

const eventType = z.string().min(1).max(120);

const CreateWebhookSchema = z.object({
  url: z.string().min(1).max(2048),
  description: z.string().max(256).optional(),
  subscribed_events: z.array(eventType).min(1).max(100),
});

const UpdateWebhookSchema = z.object({
  url: z.string().min(1).max(2048).optional(),
  description: z.string().max(256).nullable().optional(),
  subscribed_events: z.array(eventType).min(1).max(100).optional(),
  enabled: z.boolean().optional(),
});

const TestWebhookSchema = z.object({ event_type: eventType });

const DeliveryQuerySchema = z.object({
  limit: pageLimit(100, 25),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.enum(['pending', 'succeeded', 'failed', 'dead']).optional(),
  event_type: eventType.optional(),
  since: isoDate.optional(),
  until: isoDate.optional(),
  include_payload: queryFlag,
});

const WebhookPublicSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  subscribed_events: z.array(z.string()),
  enabled: z.boolean(),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
});
const WebhookWithSecretSchema = WebhookPublicSchema.extend({ secret: z.string() });

const DeliveryRowSchema = z.object({
  id: z.string(),
  external_event_id: z.string(),
  event_type: z.string(),
  status: z.enum(['pending', 'succeeded', 'failed', 'dead']),
  attempt: z.number().int(),
  response_status: z.number().int().nullable().optional(),
  error_message: z.string().nullable().optional(),
  scheduled_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

function publicWebhook(record: WebhookRecord): Record<string, unknown> {
  return {
    id: record.id,
    project_id: LOCAL_PROJECT_ID,
    url: record.url,
    description: record.description,
    subscribed_events: record.subscribedEvents,
    enabled: record.enabled,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function publicDelivery(record: WebhookDeliveryRecord, includePayload: boolean): Record<string, unknown> {
  return {
    id: record.id,
    external_event_id: record.externalEventId,
    event_type: record.eventType,
    status: record.status,
    attempt: record.attempt,
    response_status: record.responseStatus,
    error_message: record.errorMessage,
    scheduled_at: record.scheduledAt,
    completed_at: record.completedAt,
    ...(includePayload ? { payload: record.envelope.data } : {}),
  };
}

export function webhookRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/webhooks',
      summary: 'Register a webhook; the signing secret is returned once',
      tag: TAG,
      scope: 'webhooks:write',
      body: CreateWebhookSchema,
      response: { status: 201, description: 'Created.', schema: WebhookWithSecretSchema },
      handler: async ({ body, key, raw, reply }, { resources, store }) => {
        const { record, secret } = await resources.webhooks.create({
          url: body.url,
          description: body.description,
          subscribedEvents: body.subscribed_events,
        });
        store.audit({ actor: key?.id, action: 'webhook.create', target: record.id, remoteAddress: raw.ip });
        return reply.code(201).send({ ...publicWebhook(record), secret });
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/webhooks',
      summary: 'List webhooks',
      tag: TAG,
      scope: 'webhooks:read',
      response: { schema: z.object({ webhooks: z.array(WebhookPublicSchema) }) },
      handler: (_request, { resources }) => ({ webhooks: resources.webhooks.list().map(publicWebhook) }),
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/webhooks/:id',
      summary: 'Get a webhook',
      tag: TAG,
      scope: 'webhooks:read',
      response: { schema: WebhookPublicSchema },
      handler: ({ params }, { resources }) => publicWebhook(resources.webhooks.require(params['id'] ?? '')),
    }),

    defineRoute({
      method: 'PATCH',
      path: '/v1/webhooks/:id',
      summary: 'Update a webhook',
      tag: TAG,
      scope: 'webhooks:write',
      body: UpdateWebhookSchema,
      response: { schema: WebhookPublicSchema },
      handler: ({ params, body, key, raw }, { resources, store }) => {
        const record = resources.webhooks.update(params['id'] ?? '', {
          url: body.url,
          description: body.description,
          subscribedEvents: body.subscribed_events,
          enabled: body.enabled,
        });
        store.audit({ actor: key?.id, action: 'webhook.update', target: record.id, remoteAddress: raw.ip });
        return publicWebhook(record);
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/webhooks/:id',
      summary: 'Delete a webhook',
      tag: TAG,
      scope: 'webhooks:write',
      response: { schema: z.object({ ok: z.boolean() }) },
      handler: async ({ params, key, raw }, { resources, store }) => {
        await resources.webhooks.remove(params['id'] ?? '');
        store.audit({ actor: key?.id, action: 'webhook.delete', target: params['id'], remoteAddress: raw.ip });
        return { ok: true };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/webhooks/:id/rotate-secret',
      summary: 'Issue a new signing secret; the previous one keeps working for the overlap period',
      tag: TAG,
      scope: 'webhooks:write',
      response: { schema: WebhookWithSecretSchema },
      handler: async ({ params, key, raw }, { resources, store }) => {
        const { record, secret } = await resources.webhooks.rotateSecret(params['id'] ?? '');
        store.audit({ actor: key?.id, action: 'webhook.rotate_secret', target: record.id, remoteAddress: raw.ip });
        return { ...publicWebhook(record), secret };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/webhooks/:id/test',
      summary: 'Send a test event to a webhook',
      tag: TAG,
      scope: 'webhooks:write',
      body: TestWebhookSchema,
      response: {
        status: 202,
        description: 'Accepted.',
        schema: z.object({ external_event_id: z.string(), event_type: z.string() }),
      },
      handler: ({ params, body, reply }, { resources }) => {
        const event = resources.webhooks.sendTest(params['id'] ?? '', body.event_type);
        return reply.code(202).send({ external_event_id: event.id, event_type: event.type });
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/webhooks/:id/events',
      summary: 'Delivery history of a webhook',
      tag: TAG,
      scope: 'webhooks:read',
      query: DeliveryQuerySchema,
      response: {
        schema: z.object({
          events: z.array(DeliveryRowSchema),
          pagination: z.object({ limit: z.number().int(), offset: z.number().int(), total: z.number().int() }),
        }),
      },
      handler: ({ params, query }, { resources }) => {
        const { items, total } = resources.webhooks.listDeliveries(params['id'] ?? '', {
          limit: query.limit,
          offset: query.offset,
          status: query.status,
          eventType: query.event_type,
          since: query.since,
          until: query.until,
        });
        return {
          events: items.map((item) => publicDelivery(item, query.include_payload === true)),
          pagination: { limit: query.limit, offset: query.offset, total },
        };
      },
    }),
  ];
}

const WaitSchema = z.object({ timeoutMs: z.number().int().min(1).max(600_000).optional() });
const SignalSchema = z.object({ data: z.record(z.string(), z.unknown()) });
const EVENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function eventName(value: string | undefined): string {
  if (!value || !EVENT_NAME.test(value)) throw ApiError.badRequest('Invalid event name.');
  return value;
}

export function coordinationRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/events/:event_name/wait',
      summary:
        'Wait until an event is signalled (HTTP 408 on timeout). Event names are one namespace shared by every key: a waiter receives the data of whoever signals that name, so put nothing in a signal that not every holder of `events:read` may see',
      tag: 'Events',
      // Waiting receives what another caller sent: it is the reading side.
      scope: 'events:read',
      body: WaitSchema.optional(),
      response: { schema: z.object({ data: z.record(z.string(), z.unknown()) }) },
      handler: async ({ params, body }, { resources }) => {
        const name = eventName(params['event_name']);
        const data = await resources.events.wait(name, body?.timeoutMs ?? 60_000);
        if (data === null) throw new ApiError(408, `Timed out waiting for the event "${name}".`);
        return { data };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/events/:event_name',
      summary: 'Signal an event, waking every caller waiting for it. Event names are a namespace shared by every key; the data reaches every waiter on that name',
      tag: 'Events',
      scope: 'events:write',
      body: SignalSchema,
      response: { schema: SuccessResponseSchema },
      handler: ({ params, body }, { resources }) => {
        resources.events.signal(eventName(params['event_name']), body.data);
        return { data: { status: 'success' } };
      },
    }),
  ];
}
