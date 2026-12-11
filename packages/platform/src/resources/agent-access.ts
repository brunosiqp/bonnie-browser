import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { GRANTABLE_SCOPES, extractApiKey, hasScope, type ApiKeyService } from '../api/auth.js';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import { ApiError } from '../errors.js';
import { SuccessResponseSchema } from '../schema/responses.js';
import type { Store } from '../store/store.js';
import { newSecret, sha256 } from '../util/ids.js';
import { type Db, parseJson, str, strOrNull, type Row } from './db.js';
import type { EventBus } from './event-bus.js';
import { notImplemented } from './route-helpers.js';

export type AgentAccessStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'revoked';

export interface AgentAccessOptions {
  /** How long a request waits for a decision. Defaults to 10 minutes. */
  requestTtlMs?: number;
  /** Requests that may be waiting at once. Defaults to 20. */
  maxPending?: number;
  /**
   * How long a request that was never approved (expired or denied) and the
   * audit event of filing it are kept. Defaults to 24 hours.
   */
  retentionMs?: number;
  now?: () => number;
}

export interface AgentAccessRecord {
  id: string;
  agentName: string;
  description: string | null;
  scopes: string[];
  userCode: string;
  status: AgentAccessStatus;
  apiKeyId: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

/**
 * Scopes granted when a request names none: enough to drive sessions, nothing
 * administrative. `sessions:cdp` includes `sessions:interact` and
 * `sessions:view`; an agent that needs less asks for the narrower scope.
 */
export const DEFAULT_AGENT_SCOPES = ['sessions:read', 'sessions:write', 'sessions:cdp', 'tools:use'];

// No vowels and no look-alike characters, so a code never spells a word and reads unambiguously.
const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789';

export function ensureAgentAccessSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_access_requests (
      id TEXT PRIMARY KEY,
      agent_name TEXT NOT NULL,
      description TEXT,
      scopes TEXT NOT NULL,
      user_code TEXT NOT NULL,
      poll_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      api_key_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by TEXT
    );
  `);
}

function newUserCode(): string {
  const pick = (): string => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `${pick()}-${pick()}`;
}

/**
 * Pairing of an agent with the platform, in three steps:
 *
 * 1. The agent, which has no API key, files a request and receives a request
 *    id, a short code to show to its user and a secret poll token.
 * 2. A person holding an API key reviews the request and approves it by
 *    repeating the short code, or denies it.
 * 3. The agent polls with its poll token and, once approved, receives an API
 *    key limited to the approved scopes. The key is handed out exactly once.
 *
 * The clear text key only exists in memory between approval and pick-up; an
 * approval that is not collected before a restart has to be requested again.
 */
export class AgentAccessService {
  private readonly requestTtlMs: number;
  private readonly maxPending: number;
  private readonly retentionMs: number;
  private readonly purgeIntervalMs: number;
  private lastPurge = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly undelivered = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly apiKeys: ApiKeyService,
    private readonly store: Store,
    private readonly bus: EventBus,
    options: AgentAccessOptions = {},
  ) {
    this.requestTtlMs = options.requestTtlMs ?? 10 * 60_000;
    this.maxPending = options.maxPending ?? 20;
    this.retentionMs = options.retentionMs ?? 24 * 3600_000;
    // Often enough to keep the table small, rarely enough to cost nothing on a poll.
    this.purgeIntervalMs = Math.min(60_000, this.retentionMs);
    this.now = options.now ?? Date.now;
    ensureAgentAccessSchema(db);
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  private toRecord(row: Row): AgentAccessRecord {
    return {
      id: str(row.id),
      agentName: str(row.agent_name),
      description: strOrNull(row.description),
      scopes: parseJson<string[]>(row.scopes, []),
      userCode: str(row.user_code),
      status: str(row.status) as AgentAccessStatus,
      apiKeyId: strOrNull(row.api_key_id),
      createdAt: str(row.created_at),
      expiresAt: str(row.expires_at),
      decidedAt: strOrNull(row.decided_at),
      decidedBy: strOrNull(row.decided_by),
    };
  }

  /**
   * Requests nobody decided in time expire, so a request holds one of the
   * waiting slots until its expiry and no longer. Requests that never led to
   * an API key are removed once they are older than the retention period,
   * together with the audit events of filing them; grants and revoked grants
   * are kept with theirs, they are the record of who was given access.
   */
  private sweep(): void {
    const now = this.iso();
    this.db.run("UPDATE agent_access_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?", now);
    if (this.now() - this.lastPurge < this.purgeIntervalMs) return;
    this.lastPurge = this.now();
    const cutoff = this.iso(-this.retentionMs);
    this.db.run(
      "DELETE FROM agent_access_requests WHERE api_key_id IS NULL AND status IN ('expired', 'denied', 'revoked') AND COALESCE(decided_at, expires_at) < ?",
      cutoff,
    );
    // What remains on record keeps the event that says where it was filed from.
    const kept = new Set(this.db.all('SELECT id FROM agent_access_requests').map((row) => str(row.id)));
    this.store.purgeAuditEvents('agent_access.request', cutoff, kept);
  }

  /** Approvals whose key was lost with the previous process cannot be completed. */
  recover(): void {
    for (const row of this.db.all("SELECT id, api_key_id FROM agent_access_requests WHERE status = 'approved' AND decided_at IS NOT NULL AND poll_hash <> ''")) {
      if (row.api_key_id) this.store.revokeApiKey(str(row.api_key_id));
      this.db.run("UPDATE agent_access_requests SET status = 'expired', poll_hash = '' WHERE id = ?", str(row.id));
    }
    this.sweep();
  }

  list(): AgentAccessRecord[] {
    this.sweep();
    return this.db.all('SELECT * FROM agent_access_requests ORDER BY created_at DESC, id LIMIT 200').map((row) => this.toRecord(row));
  }

  get(id: string): AgentAccessRecord {
    this.sweep();
    const row = this.db.get('SELECT * FROM agent_access_requests WHERE id = ?', id);
    if (!row) throw ApiError.notFound('Access request not found.');
    return this.toRecord(row);
  }

  request(input: { agentName: string; description?: string | null; scopes?: string[] }): { record: AgentAccessRecord; pollToken: string } {
    this.sweep();
    const scopes = [...new Set(input.scopes?.length ? input.scopes : DEFAULT_AGENT_SCOPES)];
    const unknown = scopes.find((scope) => !GRANTABLE_SCOPES.includes(scope));
    if (unknown !== undefined) throw ApiError.badRequest(`Unknown scope: ${unknown}`);
    const pending = Number(this.db.get("SELECT COUNT(*) AS n FROM agent_access_requests WHERE status = 'pending'")?.n ?? 0);
    if (pending >= this.maxPending) throw ApiError.concurrencyLimited('Too many access requests are waiting for a decision.');

    const id = `aar_${randomBytes(12).toString('hex')}`;
    const pollToken = newSecret('bap_');
    this.db.run(
      "INSERT INTO agent_access_requests (id, agent_name, description, scopes, user_code, poll_hash, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
      id,
      input.agentName,
      input.description ?? null,
      JSON.stringify(scopes),
      newUserCode(),
      sha256(pollToken),
      this.iso(),
      this.iso(this.requestTtlMs),
    );
    const record = this.get(id);
    this.bus.publish('agent_access.requested', { agent_access_id: id, agent_name: record.agentName, scopes });
    return { record, pollToken };
  }

  private requirePending(id: string): AgentAccessRecord {
    const record = this.get(id);
    if (record.status !== 'pending') throw ApiError.conflict(`The access request is already ${record.status}.`);
    return record;
  }

  /** Approves a request. The approver can only hand out scopes it holds itself. */
  approve(id: string, input: { userCode: string; approver: { id: string; scopes: string[] } }): AgentAccessRecord {
    const record = this.requirePending(id);
    const given = Buffer.from(input.userCode.trim().toUpperCase());
    const expected = Buffer.from(record.userCode);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw ApiError.forbidden('The code does not match the one shown by the agent.');
    }
    const missing = record.scopes.find((scope) => !hasScope(input.approver.scopes, scope));
    if (missing !== undefined) throw ApiError.forbidden(`Your API key cannot grant ${missing}.`);

    const { record: key, key: secret } = this.apiKeys.create(`agent:${record.agentName}`.slice(0, 120), record.scopes);
    this.undelivered.set(id, secret);
    this.db.run(
      "UPDATE agent_access_requests SET status = 'approved', api_key_id = ?, decided_at = ?, decided_by = ? WHERE id = ?",
      key.id,
      this.iso(),
      input.approver.id,
      id,
    );
    this.bus.publish('agent_access.approved', { agent_access_id: id, agent_name: record.agentName, scopes: record.scopes });
    return this.get(id);
  }

  deny(id: string, approverId: string): AgentAccessRecord {
    const record = this.requirePending(id);
    this.db.run(
      "UPDATE agent_access_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ?",
      this.iso(),
      approverId,
      id,
    );
    this.bus.publish('agent_access.denied', { agent_access_id: id, agent_name: record.agentName });
    return this.get(id);
  }

  /** Withdraws a request, or the API key that was issued for it. */
  revoke(id: string): AgentAccessRecord {
    const record = this.get(id);
    if (record.apiKeyId) this.store.revokeApiKey(record.apiKeyId);
    this.undelivered.delete(id);
    this.db.run("UPDATE agent_access_requests SET status = 'revoked', poll_hash = '' WHERE id = ?", id);
    return this.get(id);
  }

  /**
   * What the agent sees when it polls. The API key is part of the answer only
   * the first time the request is found approved.
   */
  poll(id: string, pollToken: string | null): { record: AgentAccessRecord; apiKey?: string } {
    this.sweep();
    const row = this.db.get('SELECT * FROM agent_access_requests WHERE id = ?', id);
    const given = Buffer.from(sha256(pollToken ?? ''));
    const expected = Buffer.from(str(row?.poll_hash));
    // One answer for an unknown request and for a wrong token: nothing to enumerate.
    if (!row || !pollToken || expected.length !== given.length || !timingSafeEqual(given, expected)) {
      throw ApiError.unauthorized('Unknown access request or invalid poll token.');
    }
    const record = this.toRecord(row);
    if (record.status !== 'approved') return { record };
    const apiKey = this.undelivered.get(id);
    this.undelivered.delete(id);
    // The poll token has done its job once the key is out.
    this.db.run("UPDATE agent_access_requests SET poll_hash = '' WHERE id = ?", id);
    return apiKey ? { record, apiKey } : { record };
  }
}

const TAG = 'Agent Access';
const STATUS = z.enum(['pending', 'approved', 'denied', 'expired', 'revoked']);

const RequestSchema = z.object({
  agent_name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  scopes: z.array(z.string().min(1).max(60)).max(30).optional(),
});

const AccessSchema = z.object({
  id: z.string(),
  agent_name: z.string(),
  description: z.string().nullable(),
  scopes: z.array(z.string()),
  status: STATUS,
  api_key_id: z.string().nullable(),
  created_at: z.string(),
  expires_at: z.string(),
  decided_at: z.string().nullable(),
});

/** The short code is left out: only the agent that filed the request may show it to its user. */
function publicAccess(record: AgentAccessRecord): Record<string, unknown> {
  return {
    id: record.id,
    agent_name: record.agentName,
    description: record.description,
    scopes: record.scopes,
    status: record.status,
    api_key_id: record.apiKeyId,
    created_at: record.createdAt,
    expires_at: record.expiresAt,
    decided_at: record.decidedAt,
  };
}

export function agentAccessRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/v1/agent-access',
      summary: 'List agent access requests and grants',
      tag: TAG,
      scope: 'agent_access:read',
      response: { schema: z.object({ data: z.object({ count: z.number().int(), items: z.array(AccessSchema) }) }) },
      handler: (_request, { resources }) => {
        const items = resources.agentAccess.list().map(publicAccess);
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/agent-access',
      summary: 'Ask for access as an agent; a person has to approve the request (no API key needed)',
      tag: TAG,
      // Public by design: this is how an agent without a key asks for one. Nothing
      // is granted until a person approves the request with an API key.
      auth: 'none',
      // Few requests per address: each one asks for a person's attention and takes a waiting slot.
      perAddressLimit: 'pairing',
      body: RequestSchema,
      response: {
        status: 201,
        description: 'Created.',
        schema: z.object({
          data: z.object({
            request_id: z.string(),
            status: STATUS,
            user_code: z.string(),
            poll_token: z.string(),
            challenge_url: z.string(),
            expires_at: z.string(),
          }),
        }),
      },
      handler: ({ body, raw, reply, baseUrl }, { resources, store }) => {
        const { record, pollToken } = resources.agentAccess.request({
          agentName: body.agent_name,
          description: body.description,
          scopes: body.scopes,
        });
        store.audit({ action: 'agent_access.request', target: record.id, remoteAddress: raw.ip, detail: { agent_name: record.agentName } });
        return reply.code(201).send({
          data: {
            request_id: record.id,
            status: record.status,
            user_code: record.userCode,
            poll_token: pollToken,
            challenge_url: `${baseUrl}/v1/agent-access/challenge?request_id=${record.id}`,
            expires_at: record.expiresAt,
          },
        });
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/agent-access/challenge',
      summary: 'Poll the outcome of an access request with its poll token (Authorization: Bearer)',
      tag: TAG,
      auth: 'custom',
      // The poll token is checked by the handler; guesses are limited by address.
      perAddressLimit: 'general',
      query: z.object({ request_id: z.string().min(1).max(64) }),
      response: {
        schema: z.object({
          data: z.object({
            request_id: z.string(),
            status: STATUS,
            scopes: z.array(z.string()),
            api_key: z.string().optional(),
          }),
        }),
      },
      handler: ({ query, raw, reply }, { resources, store }) => {
        const { record, apiKey } = resources.agentAccess.poll(query.request_id, extractApiKey(raw.headers));
        if (apiKey) store.audit({ action: 'agent_access.collect', target: record.id, remoteAddress: raw.ip });
        return reply.header('Cache-Control', 'no-store').send({
          data: { request_id: record.id, status: record.status, scopes: record.scopes, ...(apiKey ? { api_key: apiKey } : {}) },
        });
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/agent-access/:request_id/approve',
      summary: 'Approve an access request by repeating the code the agent shows',
      tag: TAG,
      scope: 'agent_access:write',
      body: z.object({ user_code: z.string().min(1).max(20) }),
      response: { schema: z.object({ data: AccessSchema }) },
      handler: ({ params, body, key, raw }, { resources, store }) => {
        if (!key) throw ApiError.unauthorized();
        const record = resources.agentAccess.approve(params['request_id'] ?? '', {
          userCode: body.user_code,
          approver: { id: key.id, scopes: key.scopes },
        });
        store.audit({ actor: key.id, action: 'agent_access.approve', target: record.id, remoteAddress: raw.ip });
        return { data: publicAccess(record) };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/agent-access/:request_id/deny',
      summary: 'Deny an access request',
      tag: TAG,
      scope: 'agent_access:write',
      response: { schema: z.object({ data: AccessSchema }) },
      handler: ({ params, key, raw }, { resources, store }) => {
        const record = resources.agentAccess.deny(params['request_id'] ?? '', key?.id ?? '');
        store.audit({ actor: key?.id, action: 'agent_access.deny', target: record.id, remoteAddress: raw.ip });
        return { data: publicAccess(record) };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/agent-access/:request_id',
      summary: 'Revoke an access request and the API key issued for it',
      tag: TAG,
      scope: 'agent_access:write',
      response: { schema: SuccessResponseSchema },
      handler: ({ params, key, raw }, { resources, store }) => {
        const record = resources.agentAccess.revoke(params['request_id'] ?? '');
        store.audit({ actor: key?.id, action: 'agent_access.revoke', target: record.id, remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/agent-access/appendix/:appendixRef',
      summary: 'Supplementary access documents (not available locally)',
      tag: TAG,
      scope: 'agent_access:read',
      handler: () => {
        throw notImplemented('The agent access appendix');
      },
    }),
  ];
}
