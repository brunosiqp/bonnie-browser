import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import type { Store } from '../store/store.js';

export interface BillingSummary {
  plan: { name: string; price: number; currency: string };
  billing_period: { start: string; end: string };
  usage: { sessions: number; active_sessions: number; browser_seconds: number; browser_hours: number; proxy_bytes: number };
  limits: { max_concurrent_sessions: number };
  credits: { balance: number; used: number };
  total_cost: number;
}

/**
 * Usage figures of the current calendar month, read from the local session
 * history. A self-hosted platform charges nothing, so every amount is zero.
 */
export function billingSummary(store: Store, maxConcurrentSessions: number, now = new Date()): BillingSummary {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const sessions = store.listSessions({ createdFrom: start.toISOString() });
  let seconds = 0;
  let active = 0;
  for (const session of sessions) {
    const from = Date.parse(session.readyAt ?? session.createdAt);
    const to = session.endedAt ? Date.parse(session.endedAt) : now.getTime();
    if (!session.endedAt) active += 1;
    seconds += Math.max(0, Math.round((to - from) / 1000));
  }
  return {
    plan: { name: 'local', price: 0, currency: 'USD' },
    billing_period: { start: start.toISOString(), end: end.toISOString() },
    usage: {
      sessions: sessions.length,
      active_sessions: active,
      browser_seconds: seconds,
      browser_hours: Math.round((seconds / 3600) * 100) / 100,
      proxy_bytes: 0,
    },
    limits: { max_concurrent_sessions: maxConcurrentSessions },
    credits: { balance: 0, used: 0 },
    total_cost: 0,
  };
}

const BillingSchema = z.object({
  plan: z.object({ name: z.string(), price: z.number(), currency: z.string() }),
  billing_period: z.object({ start: z.string(), end: z.string() }),
  usage: z.object({
    sessions: z.number().int(),
    active_sessions: z.number().int(),
    browser_seconds: z.number().int(),
    browser_hours: z.number(),
    proxy_bytes: z.number().int(),
  }),
  limits: z.object({ max_concurrent_sessions: z.number().int() }),
  credits: z.object({ balance: z.number(), used: z.number() }),
  total_cost: z.number(),
});

export function billingRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/v1/billing',
      summary: 'Usage of the current month; a self-hosted platform has no charges',
      tag: 'Billing',
      scope: 'billing:read',
      response: { schema: z.object({ data: BillingSchema }) },
      handler: (_request, { resources, store }) => ({ data: billingSummary(store, resources.maxConcurrentSessions) }),
    }),
  ];
}
