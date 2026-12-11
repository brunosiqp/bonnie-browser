import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { ApiError } from '../errors.js';
import { redactSessionConfig, type SessionConfig } from '../schema/session-config.js';
import { newId } from '../util/ids.js';
import { type Db, num, parseJson, str, strOrNull, type Row, type Sql } from './db.js';
import type { EventBus } from './event-bus.js';

export type BatchStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';

export interface BatchOptions {
  /** Sessions of one batch being started at the same time. Defaults to 3. */
  concurrency?: number;
  /** Wait before trying again when the platform is at its concurrent session limit. Defaults to 500 ms. */
  capacityRetryMs?: number;
  /** Largest `count` accepted. Defaults to 1000. */
  maxCount?: number;
}

export interface BatchRecord {
  id: string;
  status: BatchStatus;
  total: number;
  metadata: Record<string, unknown> | null;
  /** The API key that created the batch. */
  apiKeyId: string | null;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

export interface BatchItemRecord {
  index: number;
  sessionId: string | null;
  status: BatchStatus;
  error: string | null;
  retryCount: number;
  startedAt: string | null;
  completedAt: string | null;
}

export interface BatchCounts {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  cancelled: number;
}

/** Connection details of a started session. They hold secrets and are never persisted. */
export type SessionAccess = Record<string, unknown>;
export type MintAccess = (session: ManagedSession) => SessionAccess;

interface LiveBatch {
  config: SessionConfig;
  apiKeyId: string | null;
  mint: MintAccess;
  queue: number[];
  running: number;
  cancelled: boolean;
  /** Extra attempts an item may still use after a failure. */
  attemptsLeft: Map<number, number>;
  timer: NodeJS.Timeout | null;
}

export function ensureBatchSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS batch_sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      total INTEGER NOT NULL,
      config TEXT NOT NULL,
      metadata TEXT,
      api_key_id TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS batch_session_items (
      batch_id TEXT NOT NULL,
      item_index INTEGER NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL,
      error TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT,
      completed_at TEXT,
      PRIMARY KEY (batch_id, item_index)
    );
  `);
}

const nowIso = (): string => new Date().toISOString();

/** Starts N sessions with one configuration, a few at a time. */
export class BatchService {
  readonly maxCount: number;
  private readonly concurrency: number;
  private readonly capacityRetryMs: number;
  private readonly live = new Map<string, LiveBatch>();
  private readonly access = new Map<string, Map<number, { sessionId: string; access: SessionAccess }>>();
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly engine: SessionEngine,
    private readonly bus: EventBus,
    options: BatchOptions = {},
  ) {
    this.concurrency = Math.max(1, options.concurrency ?? 3);
    this.capacityRetryMs = options.capacityRetryMs ?? 500;
    this.maxCount = options.maxCount ?? 1000;
    ensureBatchSchema(db);
    // The connection details of a session are of no use, and not kept, once it ended.
    engine.addHooks({ onTerminated: (session) => this.forgetAccess(session.id) });
  }

  private forgetAccess(sessionId: string): void {
    for (const [batchId, entries] of this.access) {
      for (const [index, entry] of entries) {
        if (entry.sessionId === sessionId) entries.delete(index);
      }
      if (entries.size === 0) this.access.delete(batchId);
    }
  }

  /** Number of sessions whose connection details are still held in memory. */
  get heldAccessCount(): number {
    let count = 0;
    for (const entries of this.access.values()) count += entries.size;
    return count;
  }

  /** Batches interrupted by a restart cannot continue: their open items are failed. */
  recover(): void {
    for (const row of this.db.all("SELECT id FROM batch_sessions WHERE status IN ('pending', 'processing')")) {
      const id = str(row.id);
      this.db.run(
        "UPDATE batch_session_items SET status = 'failed', error = 'The platform restarted.', completed_at = ? WHERE batch_id = ? AND status IN ('pending', 'processing')",
        nowIso(),
        id,
      );
      this.settle(id, false);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const batch of this.live.values()) {
      if (batch.timer) clearTimeout(batch.timer);
      batch.queue.length = 0;
    }
    this.live.clear();
  }

  // --------------------------------------------------------------- reads

  private toRecord(row: Row): BatchRecord {
    return {
      id: str(row.id),
      status: str(row.status) as BatchStatus,
      total: num(row.total),
      metadata: parseJson<Record<string, unknown> | null>(row.metadata, null),
      apiKeyId: strOrNull(row.api_key_id),
      createdAt: str(row.created_at),
      completedAt: strOrNull(row.completed_at),
      error: strOrNull(row.error),
    };
  }

  get(id: string): BatchRecord {
    const row = this.db.get('SELECT * FROM batch_sessions WHERE id = ?', id);
    if (!row) throw ApiError.notFound('Batch not found.');
    return this.toRecord(row);
  }

  /** The session configuration of a batch, as stored (secrets replaced). */
  configOf(id: string): SessionConfig {
    const row = this.db.get('SELECT config FROM batch_sessions WHERE id = ?', id);
    if (!row) throw ApiError.notFound('Batch not found.');
    return this.live.get(id)?.config ?? parseJson<SessionConfig>(row.config, {});
  }

  list(filter: { status?: BatchStatus; createdAfter?: string; createdBefore?: string; page: number; limit: number }): {
    items: BatchRecord[];
    total: number;
  } {
    const where = ['1 = 1'];
    const params: Sql[] = [];
    if (filter.status) (where.push('status = ?'), params.push(filter.status));
    if (filter.createdAfter) (where.push('created_at > ?'), params.push(new Date(filter.createdAfter).toISOString()));
    if (filter.createdBefore) (where.push('created_at < ?'), params.push(new Date(filter.createdBefore).toISOString()));
    const clause = where.join(' AND ');
    const total = num(this.db.get(`SELECT COUNT(*) AS n FROM batch_sessions WHERE ${clause}`, ...params)?.n);
    const rows = this.db.all(
      `SELECT * FROM batch_sessions WHERE ${clause} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      ...params,
      filter.limit,
      (filter.page - 1) * filter.limit,
    );
    return { items: rows.map((row) => this.toRecord(row)), total };
  }

  items(id: string): BatchItemRecord[] {
    return this.db.all('SELECT * FROM batch_session_items WHERE batch_id = ? ORDER BY item_index', id).map((row) => ({
      index: num(row.item_index),
      sessionId: strOrNull(row.session_id),
      status: str(row.status) as BatchStatus,
      error: strOrNull(row.error),
      retryCount: num(row.retry_count),
      startedAt: strOrNull(row.started_at),
      completedAt: strOrNull(row.completed_at),
    }));
  }

  counts(id: string): BatchCounts {
    const counts: BatchCounts = { pending: 0, processing: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const row of this.db.all('SELECT status, COUNT(*) AS n FROM batch_session_items WHERE batch_id = ? GROUP BY status', id)) {
      const status = str(row.status) as BatchStatus;
      if (status in counts) counts[status] = num(row.n);
    }
    return counts;
  }

  /** Connection details of an item's session, while this process still knows them. */
  accessOf(id: string, index: number): SessionAccess | undefined {
    return this.access.get(id)?.get(index)?.access;
  }

  /** Lifecycle phase that best describes where the batch is. */
  phase(id: string): 'queued' | 'provisioning' | 'configuring' | 'ready' {
    const items = this.items(id);
    const processing = items.find((item) => item.status === 'processing');
    if (processing) {
      const phase = processing.sessionId ? this.engine.get(processing.sessionId)?.phase : undefined;
      return phase === 'configuring' || phase === 'ready' ? phase : 'provisioning';
    }
    return items.some((item) => item.status === 'pending') ? 'queued' : 'ready';
  }

  // ------------------------------------------------------------- mutations

  create(input: {
    count: number;
    config: SessionConfig;
    metadata?: Record<string, unknown>;
    apiKeyId: string | null;
    mint: MintAccess;
  }): BatchRecord {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > this.maxCount) {
      throw ApiError.badRequest(`Session count must be between 1 and ${this.maxCount}.`);
    }
    const id = newId();
    const createdAt = nowIso();
    this.db.exec('BEGIN');
    try {
      this.db.run(
        "INSERT INTO batch_sessions (id, status, total, config, metadata, api_key_id, created_at) VALUES (?, 'pending', ?, ?, ?, ?, ?)",
        id,
        input.count,
        JSON.stringify(redactSessionConfig(input.config)),
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.apiKeyId,
        createdAt,
      );
      for (let index = 0; index < input.count; index += 1) {
        this.db.run("INSERT INTO batch_session_items (batch_id, item_index, status) VALUES (?, ?, 'pending')", id, index);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.live.set(id, {
      config: input.config,
      apiKeyId: input.apiKeyId,
      mint: input.mint,
      queue: Array.from({ length: input.count }, (_, index) => index),
      running: 0,
      cancelled: false,
      attemptsLeft: new Map(),
      timer: null,
    });
    setImmediate(() => this.pump(id));
    return this.get(id);
  }

  /** Stops what has not finished yet. Sessions that are already running stay up. */
  cancel(id: string): number {
    const record = this.get(id);
    if (record.status !== 'pending' && record.status !== 'processing') {
      throw ApiError.conflict(`The batch is already ${record.status}.`);
    }
    const batch = this.live.get(id);
    const open = this.items(id).filter((item) => item.status === 'pending' || item.status === 'processing');
    if (batch) {
      batch.cancelled = true;
      batch.queue.length = 0;
    }
    this.db.run(
      "UPDATE batch_session_items SET status = 'cancelled', completed_at = ? WHERE batch_id = ? AND status = 'pending'",
      nowIso(),
      id,
    );
    for (const item of open) {
      if (item.status === 'processing' && item.sessionId) void this.engine.terminate(item.sessionId, 'batch_cancelled');
    }
    this.db.run("UPDATE batch_sessions SET status = 'cancelled', completed_at = ? WHERE id = ?", nowIso(), id);
    if (!batch || batch.running === 0) this.live.delete(id);
    return open.length;
  }

  /** Ends every session of the batch and forgets it. */
  async remove(id: string): Promise<{ deleted: number; failures: Array<{ session_id: string; error: string }> }> {
    const record = this.get(id);
    if (record.status === 'pending' || record.status === 'processing') this.cancel(id);
    const failures: Array<{ session_id: string; error: string }> = [];
    let deleted = 0;
    await Promise.all(
      this.items(id).map(async (item) => {
        if (!item.sessionId || !this.engine.get(item.sessionId)) return;
        try {
          await this.engine.terminate(item.sessionId, 'batch_deleted');
          deleted += 1;
        } catch (error) {
          failures.push({ session_id: item.sessionId, error: error instanceof Error ? error.message : String(error) });
        }
      }),
    );
    this.db.run('DELETE FROM batch_session_items WHERE batch_id = ?', id);
    this.db.run('DELETE FROM batch_sessions WHERE id = ?', id);
    this.access.delete(id);
    this.live.delete(id);
    return { deleted, failures };
  }

  /** Puts failed (and optionally cancelled) items back in the queue. */
  retry(
    id: string,
    input: { retryFailedOnly: boolean; maxRetries: number; apiKeyId: string | null; mint: MintAccess },
  ): number {
    this.get(id);
    const wanted = input.retryFailedOnly ? ['failed'] : ['failed', 'cancelled'];
    const targets = this.items(id).filter((item) => wanted.includes(item.status));
    if (targets.length === 0) throw ApiError.badRequest('The batch has no sessions to retry.');

    let batch = this.live.get(id);
    if (!batch) {
      const stored = parseJson<SessionConfig>(this.db.get('SELECT config FROM batch_sessions WHERE id = ?', id)?.config, {});
      if (stored.session?.proxy?.password === '***') {
        throw ApiError.conflict('The proxy password of this batch is no longer available; create a new batch.');
      }
      batch = { config: stored, apiKeyId: input.apiKeyId, mint: input.mint, queue: [], running: 0, cancelled: false, attemptsLeft: new Map(), timer: null };
      this.live.set(id, batch);
    }
    batch.cancelled = false;
    batch.mint = input.mint;
    for (const item of targets) {
      this.db.run(
        "UPDATE batch_session_items SET status = 'pending', error = NULL, session_id = NULL, started_at = NULL, completed_at = NULL WHERE batch_id = ? AND item_index = ?",
        id,
        item.index,
      );
      this.access.get(id)?.delete(item.index);
      batch.attemptsLeft.set(item.index, input.maxRetries - 1);
      batch.queue.push(item.index);
    }
    this.db.run("UPDATE batch_sessions SET status = 'processing', completed_at = NULL, error = NULL WHERE id = ?", id);
    setImmediate(() => this.pump(id));
    return targets.length;
  }

  // -------------------------------------------------------------- engine

  private setItem(id: string, index: number, patch: Record<string, Sql>): void {
    const columns = Object.keys(patch);
    this.db.run(
      `UPDATE batch_session_items SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE batch_id = ? AND item_index = ?`,
      ...Object.values(patch),
      id,
      index,
    );
  }

  private pump(id: string): void {
    const batch = this.live.get(id);
    if (!batch || this.stopped || batch.cancelled) return;
    while (batch.running < this.concurrency && batch.queue.length > 0) {
      const index = batch.queue.shift() as number;
      let session: ManagedSession;
      try {
        session = this.engine.enqueue(batch.config, { apiKeyId: batch.apiKeyId });
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) {
          // The platform is full: keep the item queued and look again shortly.
          batch.queue.unshift(index);
          if (!batch.timer) {
            batch.timer = setTimeout(() => {
              batch.timer = null;
              this.pump(id);
            }, this.capacityRetryMs);
            batch.timer.unref();
          }
          break;
        }
        this.fail(id, batch, index, error);
        continue;
      }
      batch.running += 1;
      this.db.run("UPDATE batch_sessions SET status = 'processing' WHERE id = ? AND status = 'pending'", id);
      this.setItem(id, index, { status: 'processing', session_id: session.id, started_at: nowIso(), error: null });
      session.ready.then(
        (ready) => {
          batch.running -= 1;
          let entries = this.access.get(id);
          if (!entries) this.access.set(id, (entries = new Map()));
          try {
            if (this.engine.get(ready.id)?.phase === 'ready') entries.set(index, { sessionId: ready.id, access: batch.mint(ready) });
          } catch {
            // The session is up; only its connection details could not be minted.
          }
          this.setItem(id, index, { status: 'completed', completed_at: nowIso() });
          this.advance(id, batch);
        },
        (error: unknown) => {
          batch.running -= 1;
          if (batch.cancelled) this.setItem(id, index, { status: 'cancelled', completed_at: nowIso() });
          else this.fail(id, batch, index, error);
          this.advance(id, batch);
        },
      );
    }
    if (batch.running === 0 && batch.queue.length === 0) this.advance(id, batch);
  }

  private fail(id: string, batch: LiveBatch, index: number, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const left = batch.attemptsLeft.get(index) ?? 0;
    if (left > 0 && !batch.cancelled) {
      batch.attemptsLeft.set(index, left - 1);
      this.db.run(
        "UPDATE batch_session_items SET status = 'pending', error = ?, retry_count = retry_count + 1 WHERE batch_id = ? AND item_index = ?",
        message,
        id,
        index,
      );
      batch.queue.push(index);
      return;
    }
    this.setItem(id, index, { status: 'failed', error: message, completed_at: nowIso() });
  }

  private advance(id: string, batch: LiveBatch): void {
    if (this.stopped) return;
    if (batch.cancelled) {
      if (batch.running === 0) this.live.delete(id);
      return;
    }
    if (batch.queue.length > 0) return this.pump(id);
    if (batch.running > 0) return;
    this.live.delete(id);
    this.settle(id, true);
  }

  /** Writes the final status of a batch whose items are all finished. */
  private settle(id: string, announce: boolean): void {
    const counts = this.counts(id);
    const status: BatchStatus = counts.completed > 0 || counts.failed === 0 ? 'completed' : 'failed';
    const record = this.get(id);
    this.db.run(
      'UPDATE batch_sessions SET status = ?, completed_at = ?, error = ? WHERE id = ?',
      status,
      nowIso(),
      status === 'failed' ? 'No session of the batch could be started.' : null,
      id,
    );
    if (!announce) return;
    this.bus.publish(`batch.${status}`, {
      batch_id: id,
      total_requests: record.total,
      completed_requests: counts.completed,
      failed_requests: counts.failed,
    });
  }
}
