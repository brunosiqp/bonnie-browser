import { randomBytes } from 'node:crypto';
import { signHmac, verifyHmac, type VerifyHmacOptions } from '@bonnie/vault';
import { ApiError } from '../errors.js';
import { type Db, bool, num, numOrNull, parseJson, str, strOrNull, type Row, type Sql } from './db.js';
import { EVENT_TYPE_PATTERN, newEventId, type EventBus, type PlatformEvent } from './event-bus.js';
import type { SecretStore } from './secret-store.js';
import { SsrfError, checkTargetUrl, safeRequest, type LookupFn, type TargetPolicy } from './ssrf.js';

export const WEBHOOK_SIGNATURE_HEADER = 'Bonnie-Signature';
/** Waits between the six delivery attempts: 77.5 s from the first to the last. */
export const DEFAULT_WEBHOOK_RETRY_DELAYS_MS = [2500, 5000, 10_000, 20_000, 40_000];
export const LOCAL_PROJECT_ID = '00000000-0000-0000-0000-000000000000';

export interface WebhookOptions {
  /** Accept loopback / private network targets and plain http. Defaults to false. */
  allowPrivateTargets?: boolean;
  /**
   * Hosts (`host` or `host:port`) accepted as targets although they are on a
   * loopback, private or link-local address. Everything else on those networks
   * stays refused.
   */
  allowedTargets?: string[];
  /** Waits between attempts; the number of attempts is one more than its length. */
  retryDelaysMs?: number[];
  /** Per attempt. Defaults to 10 s. */
  timeoutMs?: number;
  /** Defaults to 50. */
  maxWebhooks?: number;
  /** How long the previous secret keeps signing after a rotation. Defaults to 24 h. */
  secretOverlapMs?: number;
  /** Delivery history kept. Defaults to 7 days. */
  historyRetentionMs?: number;
  /** DNS resolver, replaceable in tests. */
  lookup?: LookupFn;
  now?: () => number;
}

export interface WebhookRecord {
  id: string;
  url: string;
  description: string | null;
  subscribedEvents: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  previousSecretExpiresAt: string | null;
}

export type DeliveryStatus = 'pending' | 'succeeded' | 'failed' | 'dead';

export interface WebhookDeliveryRecord {
  id: string;
  webhookId: string;
  externalEventId: string;
  eventType: string;
  status: DeliveryStatus;
  attempt: number;
  responseStatus: number | null;
  errorMessage: string | null;
  scheduledAt: string | null;
  completedAt: string | null;
  createdAt: string;
  envelope: PlatformEvent;
}

export interface DeliveryFilter {
  limit: number;
  offset: number;
  status?: DeliveryStatus;
  eventType?: string;
  since?: string;
  until?: string;
}

export function ensureWebhookSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      description TEXT,
      subscribed_events TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      previous_secret_expires_at TEXT
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      external_event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      response_status INTEGER,
      error_message TEXT,
      scheduled_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      envelope TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook ON webhook_deliveries (webhook_id, created_at);
  `);
}

/** `*`, `session.*` or a full event type. */
export function isValidSubscription(value: string): boolean {
  if (value === '*') return true;
  if (value.endsWith('.*')) return /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/.test(value.slice(0, -2));
  return EVENT_TYPE_PATTERN.test(value);
}

export function subscriptionMatches(subscriptions: string[], type: string): boolean {
  return subscriptions.some(
    (entry) => entry === '*' || entry === type || (entry.endsWith('.*') && type.startsWith(entry.slice(0, -1))),
  );
}

/**
 * Builds the signature header for a body. With more than one secret (during a
 * rotation overlap) the header carries one `v1=` per secret, so a receiver
 * holding either of them accepts the delivery.
 */
export function signWebhookBody(secrets: string[], body: string, timestampSeconds: number): string {
  const parts = secrets.map((secret) => signHmac(secret, body, { timestamp: timestampSeconds }));
  const [first, ...rest] = parts as [string, ...string[]];
  return [first, ...rest.map((part) => part.slice(part.indexOf(',') + 1))].join(',');
}

/** Receiver side check of a `Bonnie-Signature` header: HMAC match and timestamp within tolerance. */
export function verifyWebhookSignature(
  secret: string,
  body: string | Uint8Array,
  header: string,
  options: VerifyHmacOptions = {},
): boolean {
  return verifyHmac(secret, body, header, options);
}

/**
 * Receiver side replay guard: remembers event ids for as long as their
 * signature timestamp stays acceptable, so a captured delivery cannot be
 * accepted twice inside the tolerance window.
 */
export class WebhookReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly windowMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** True the first time an id is seen inside the window. */
  accept(eventId: string): boolean {
    const now = this.now();
    for (const [id, at] of this.seen) if (now - at > this.windowMs) this.seen.delete(id);
    if (this.seen.has(eventId)) return false;
    this.seen.set(eventId, now);
    return true;
  }
}

const secretId = (id: string): string => `webhook:${id}:secret`;
const previousSecretId = (id: string): string => `webhook:${id}:previous-secret`;

/** Registers webhooks and delivers bus events to them, signed and with retries. */
export class WebhookService {
  private readonly policy: TargetPolicy;
  private readonly retryDelaysMs: number[];
  private readonly timeoutMs: number;
  private readonly maxWebhooks: number;
  private readonly secretOverlapMs: number;
  private readonly historyRetentionMs: number;
  private readonly lookup?: LookupFn;
  private readonly now: () => number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    private readonly bus: EventBus,
    options: WebhookOptions = {},
  ) {
    this.policy = { allowPrivateTargets: options.allowPrivateTargets ?? false, allowedHosts: options.allowedTargets ?? [] };
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_WEBHOOK_RETRY_DELAYS_MS;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxWebhooks = options.maxWebhooks ?? 50;
    this.secretOverlapMs = options.secretOverlapMs ?? 24 * 3600_000;
    this.historyRetentionMs = options.historyRetentionMs ?? 7 * 24 * 3600_000;
    this.lookup = options.lookup;
    this.now = options.now ?? Date.now;
    ensureWebhookSchema(db);
    this.unsubscribe = bus.subscribe((event) => this.dispatch(event));
  }

  get maxAttempts(): number {
    return this.retryDelaysMs.length + 1;
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  /** Drops old history and resumes deliveries that were waiting when the platform stopped. */
  start(): void {
    this.db.run('DELETE FROM webhook_deliveries WHERE created_at < ?', this.iso(-this.historyRetentionMs));
    for (const row of this.db.all("SELECT id, scheduled_at FROM webhook_deliveries WHERE status IN ('pending', 'failed')")) {
      const due = row.scheduled_at ? Date.parse(str(row.scheduled_at)) - this.now() : 0;
      this.schedule(str(row.id), Math.max(0, due));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.inFlight]);
  }

  // ------------------------------------------------------------- registry

  private toRecord(row: Row): WebhookRecord {
    return {
      id: str(row.id),
      url: str(row.url),
      description: strOrNull(row.description),
      subscribedEvents: parseJson<string[]>(row.subscribed_events, []),
      enabled: bool(row.enabled),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
      deletedAt: strOrNull(row.deleted_at),
      previousSecretExpiresAt: strOrNull(row.previous_secret_expires_at),
    };
  }

  private validateUrl(url: string): string {
    try {
      return checkTargetUrl(url, this.policy).toString();
    } catch (error) {
      if (error instanceof SsrfError) throw ApiError.badRequest(`Invalid webhook URL: ${error.message}`);
      throw error;
    }
  }

  private validateEvents(events: string[]): string[] {
    const unique = [...new Set(events)];
    const invalid = unique.find((entry) => !isValidSubscription(entry));
    if (invalid !== undefined) throw ApiError.badRequest(`Unknown event type: ${invalid}`);
    return unique;
  }

  list(): WebhookRecord[] {
    return this.db.all('SELECT * FROM webhooks WHERE deleted_at IS NULL ORDER BY created_at, id').map((row) => this.toRecord(row));
  }

  /** Looks a webhook up; deleted ones are only returned with `includeDeleted`. */
  find(id: string, includeDeleted = false): WebhookRecord | undefined {
    const row = this.db.get('SELECT * FROM webhooks WHERE id = ?', id);
    if (!row) return undefined;
    const record = this.toRecord(row);
    return record.deletedAt && !includeDeleted ? undefined : record;
  }

  require(id: string, includeDeleted = false): WebhookRecord {
    const record = this.find(id, includeDeleted);
    if (!record) throw ApiError.notFound('Webhook not found.');
    return record;
  }

  async create(input: { url: string; description?: string | null; subscribedEvents: string[] }): Promise<{ record: WebhookRecord; secret: string }> {
    const url = this.validateUrl(input.url);
    const events = this.validateEvents(input.subscribedEvents);
    if (this.list().length >= this.maxWebhooks) {
      throw ApiError.conflict(`Webhook limit reached (${this.maxWebhooks}).`);
    }
    const id = `wh_${randomBytes(12).toString('hex')}`;
    const secret = randomBytes(32).toString('hex');
    await this.secrets.put(secretId(id), secret);
    const now = this.iso();
    this.db.run(
      'INSERT INTO webhooks (id, url, description, subscribed_events, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      id,
      url,
      input.description ?? null,
      JSON.stringify(events),
      now,
      now,
    );
    return { record: this.require(id), secret };
  }

  update(
    id: string,
    patch: { url?: string; description?: string | null; subscribedEvents?: string[]; enabled?: boolean },
  ): WebhookRecord {
    const current = this.require(id);
    const url = patch.url !== undefined ? this.validateUrl(patch.url) : current.url;
    const events = patch.subscribedEvents !== undefined ? this.validateEvents(patch.subscribedEvents) : current.subscribedEvents;
    this.db.run(
      'UPDATE webhooks SET url = ?, description = ?, subscribed_events = ?, enabled = ?, updated_at = ? WHERE id = ?',
      url,
      patch.description !== undefined ? patch.description : current.description,
      JSON.stringify(events),
      (patch.enabled ?? current.enabled) ? 1 : 0,
      this.iso(),
      id,
    );
    return this.require(id);
  }

  /** Soft delete: the delivery history stays readable until it ages out. */
  async remove(id: string): Promise<void> {
    this.require(id);
    this.db.run('UPDATE webhooks SET deleted_at = ?, enabled = 0, updated_at = ? WHERE id = ?', this.iso(), this.iso(), id);
    await this.secrets.delete(secretId(id));
    await this.secrets.delete(previousSecretId(id));
  }

  /** Issues a new secret. The previous one keeps signing for the overlap period. */
  async rotateSecret(id: string): Promise<{ record: WebhookRecord; secret: string }> {
    this.require(id);
    const previous = await this.secrets.get(secretId(id));
    const secret = randomBytes(32).toString('hex');
    if (previous) await this.secrets.put(previousSecretId(id), previous);
    await this.secrets.put(secretId(id), secret);
    this.db.run(
      'UPDATE webhooks SET previous_secret_expires_at = ?, updated_at = ? WHERE id = ?',
      previous ? this.iso(this.secretOverlapMs) : null,
      this.iso(),
      id,
    );
    return { record: this.require(id), secret };
  }

  private async signingSecrets(record: WebhookRecord): Promise<string[]> {
    const secrets: string[] = [];
    const current = await this.secrets.get(secretId(record.id));
    if (current) secrets.push(current);
    if (record.previousSecretExpiresAt) {
      if (Date.parse(record.previousSecretExpiresAt) > this.now()) {
        const previous = await this.secrets.get(previousSecretId(record.id));
        if (previous) secrets.push(previous);
      } else {
        await this.secrets.delete(previousSecretId(record.id));
        this.db.run('UPDATE webhooks SET previous_secret_expires_at = NULL WHERE id = ?', record.id);
      }
    }
    return secrets;
  }

  // ------------------------------------------------------------- delivery

  private toDelivery(row: Row): WebhookDeliveryRecord {
    return {
      id: str(row.id),
      webhookId: str(row.webhook_id),
      externalEventId: str(row.external_event_id),
      eventType: str(row.event_type),
      status: str(row.status) as DeliveryStatus,
      attempt: num(row.attempt),
      responseStatus: numOrNull(row.response_status),
      errorMessage: strOrNull(row.error_message),
      scheduledAt: strOrNull(row.scheduled_at),
      completedAt: strOrNull(row.completed_at),
      createdAt: str(row.created_at),
      envelope: parseJson<PlatformEvent>(row.envelope, { id: '', type: '', created_at: '', text: '', data: {} }),
    };
  }

  listDeliveries(webhookId: string, filter: DeliveryFilter): { items: WebhookDeliveryRecord[]; total: number } {
    this.require(webhookId, true);
    const where = ['webhook_id = ?'];
    const params: Sql[] = [webhookId];
    if (filter.status) (where.push('status = ?'), params.push(filter.status));
    if (filter.eventType) (where.push('event_type = ?'), params.push(filter.eventType));
    if (filter.since) (where.push('created_at >= ?'), params.push(new Date(filter.since).toISOString()));
    if (filter.until) (where.push('created_at <= ?'), params.push(new Date(filter.until).toISOString()));
    const clause = where.join(' AND ');
    const total = num(this.db.get(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE ${clause}`, ...params)?.n);
    const rows = this.db.all(
      `SELECT * FROM webhook_deliveries WHERE ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      ...params,
      filter.limit,
      filter.offset,
    );
    return { items: rows.map((row) => this.toDelivery(row)), total };
  }

  /** Queues `event` for every enabled webhook subscribed to its type. */
  dispatch(event: PlatformEvent): void {
    if (this.stopped) return;
    for (const record of this.list()) {
      if (!record.enabled || !subscriptionMatches(record.subscribedEvents, event.type)) continue;
      this.enqueue(record, event);
    }
  }

  /** Sends a sample event of the given type to one webhook, whatever it subscribes to. */
  sendTest(id: string, eventType: string): PlatformEvent {
    const record = this.require(id);
    if (!EVENT_TYPE_PATTERN.test(eventType)) throw ApiError.badRequest(`Unknown event type: ${eventType}`);
    const event: PlatformEvent = {
      id: newEventId(),
      type: eventType,
      created_at: this.iso(),
      text: `Test event of type ${eventType} sent from Bonnie.`,
      data: { test: true, webhook_id: record.id },
    };
    this.enqueue(record, event);
    return event;
  }

  private enqueue(record: WebhookRecord, event: PlatformEvent): void {
    const id = `whd_${randomBytes(12).toString('hex')}`;
    const now = this.iso();
    this.db.run(
      "INSERT INTO webhook_deliveries (id, webhook_id, external_event_id, event_type, status, attempt, scheduled_at, created_at, envelope) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)",
      id,
      record.id,
      event.id,
      event.type,
      now,
      now,
      JSON.stringify(event),
    );
    this.schedule(id, 0);
  }

  private schedule(deliveryId: string, delayMs: number): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(deliveryId);
      const run = this.attempt(deliveryId).catch(() => undefined);
      this.inFlight.add(run);
      void run.finally(() => this.inFlight.delete(run));
    }, delayMs);
    timer.unref();
    this.timers.set(deliveryId, timer);
  }

  private finish(deliveryId: string, status: DeliveryStatus, attempt: number, responseStatus: number | null, error: string | null, retryInMs?: number): void {
    this.db.run(
      'UPDATE webhook_deliveries SET status = ?, attempt = ?, response_status = ?, error_message = ?, scheduled_at = ?, completed_at = ? WHERE id = ?',
      status,
      attempt,
      responseStatus,
      error,
      retryInMs !== undefined ? this.iso(retryInMs) : null,
      retryInMs !== undefined ? null : this.iso(),
      deliveryId,
    );
    if (retryInMs !== undefined) this.schedule(deliveryId, retryInMs);
  }

  private async attempt(deliveryId: string): Promise<void> {
    const row = this.db.get('SELECT * FROM webhook_deliveries WHERE id = ?', deliveryId);
    if (!row) return;
    const delivery = this.toDelivery(row);
    if (delivery.status === 'succeeded' || delivery.status === 'dead') return;
    const attempt = delivery.attempt + 1;
    const record = this.find(delivery.webhookId);
    if (!record || !record.enabled) {
      return this.finish(deliveryId, 'dead', delivery.attempt, null, 'The webhook was disabled or deleted.');
    }
    const secrets = await this.signingSecrets(record);
    if (secrets.length === 0) return this.finish(deliveryId, 'dead', delivery.attempt, null, 'The webhook has no signing secret.');

    const body = JSON.stringify(delivery.envelope);
    let responseStatus: number | null = null;
    let error: string | null = null;
    let refused = false;
    try {
      const response = await safeRequest(record.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          'User-Agent': 'Bonnie-Webhooks/1',
          [WEBHOOK_SIGNATURE_HEADER]: signWebhookBody(secrets, body, Math.floor(this.now() / 1000)),
          'Bonnie-Event-Id': delivery.externalEventId,
          'Bonnie-Event-Type': delivery.eventType,
          'Bonnie-Delivery-Attempt': String(attempt),
        },
        body,
        timeoutMs: this.timeoutMs,
        policy: this.policy,
        lookup: this.lookup,
      });
      responseStatus = response.status;
      if (response.status < 200 || response.status >= 300) error = `The endpoint answered HTTP ${response.status}.`;
    } catch (failure) {
      refused = failure instanceof SsrfError;
      error = failure instanceof Error ? failure.message : String(failure);
    }
    if (this.stopped) return;
    if (error === null) return this.finish(deliveryId, 'succeeded', attempt, responseStatus, null);
    // A refused target will not become acceptable by trying again.
    const delay = refused ? undefined : this.retryDelaysMs[attempt - 1];
    if (delay === undefined) return this.finish(deliveryId, 'dead', attempt, responseStatus, error);
    this.finish(deliveryId, 'failed', attempt, responseStatus, error, delay);
  }
}
