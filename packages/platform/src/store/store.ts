import { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../util/ids.js';
import { migrate } from './migrations.js';
import { resolveDataPaths, type DataPaths } from './paths.js';

type Sql = string | number | bigint | null | Uint8Array;
type Row = Record<string, Sql>;

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface SessionRecord {
  id: string;
  status: string;
  driver: string;
  config: Record<string, unknown>;
  tags: string[];
  headless: boolean;
  recording: boolean;
  proxy: boolean;
  profileName: string | null;
  apiKeyId: string | null;
  pid: number | null;
  createdAt: string;
  readyAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  error: string | null;
}

export interface SessionEventRecord {
  id: number;
  sessionId: string;
  at: string;
  type: string;
  data: unknown;
}

export interface AsyncRequestRecord {
  id: string;
  sessionId: string | null;
  status: string;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

export interface SessionTokenRecord {
  id: string;
  sessionId: string;
  scope: string;
  tokenHash: string;
  singleUse: boolean;
  allowedIps: string[] | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

export interface ProfileRecord {
  name: string;
  description: string | null;
  source: string;
  sessionId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecordingRecord {
  id: string;
  sessionId: string;
  isPrimary: boolean;
  status: string;
  frameCount: number;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
  endedAt: string | null;
}

export interface AuditEventRecord {
  id: number;
  at: string;
  actor: string | null;
  action: string;
  target: string | null;
  remoteAddress: string | null;
  detail: unknown;
}

export interface SessionListFilter {
  statuses?: string[];
  activeOnly?: boolean;
  tags?: string[];
  search?: string[];
  createdFrom?: string;
  createdTo?: string;
  proxy?: boolean;
  profileName?: string;
}

function json<T>(value: Sql | undefined, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const str = (value: Sql | undefined): string => (value == null ? '' : String(value));
const strOrNull = (value: Sql | undefined): string | null => (value == null ? null : String(value));
const bool = (value: Sql | undefined): boolean => Number(value ?? 0) !== 0;

const SESSION_COLUMNS: Record<string, string> = {
  status: 'status',
  tags: 'tags',
  pid: 'pid',
  readyAt: 'ready_at',
  endedAt: 'ended_at',
  endReason: 'end_reason',
  error: 'error',
  profileName: 'profile_name',
  config: 'config',
};

/** Synchronous persistence layer on top of `node:sqlite`. */
export class Store {
  readonly paths: DataPaths;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dataDir: string) {
    this.paths = resolveDataPaths(dataDir);
    this.db = new DatabaseSync(this.paths.database);
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      migrate(this.db);
      // Tokens that expired while the platform was not running are of no use to anyone.
      this.db.prepare('DELETE FROM session_tokens WHERE expires_at <= ?').run(nowIso());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get schemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    return row.user_version;
  }

  /** The underlying connection, for modules that own their tables (`ensureSchema(db)`). */
  get database(): DatabaseSync {
    return this.db;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private run(sql: string, ...params: Sql[]): void {
    if (this.closed) return;
    this.db.prepare(sql).run(...params);
  }

  private get(sql: string, ...params: Sql[]): Row | undefined {
    if (this.closed) return undefined;
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: Sql[]): Row[] {
    if (this.closed) return [];
    return this.db.prepare(sql).all(...params) as Row[];
  }

  // ---------------------------------------------------------------- API keys

  private toApiKey(row: Row): ApiKeyRecord {
    return {
      id: str(row.id),
      name: str(row.name),
      keyHash: str(row.key_hash),
      keyPrefix: str(row.key_prefix),
      scopes: json<string[]>(row.scopes, []),
      createdAt: str(row.created_at),
      lastUsedAt: strOrNull(row.last_used_at),
      revokedAt: strOrNull(row.revoked_at),
    };
  }

  insertApiKey(record: Pick<ApiKeyRecord, 'id' | 'name' | 'keyHash' | 'keyPrefix' | 'scopes'>): ApiKeyRecord {
    this.run(
      'INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      record.id,
      record.name,
      record.keyHash,
      record.keyPrefix,
      JSON.stringify(record.scopes),
      nowIso(),
    );
    return this.getApiKeyByHash(record.keyHash) as ApiKeyRecord;
  }

  getApiKeyByHash(hash: string): ApiKeyRecord | undefined {
    const row = this.get('SELECT * FROM api_keys WHERE key_hash = ?', hash);
    return row ? this.toApiKey(row) : undefined;
  }

  getApiKey(id: string): ApiKeyRecord | undefined {
    const row = this.get('SELECT * FROM api_keys WHERE id = ?', id);
    return row ? this.toApiKey(row) : undefined;
  }

  listApiKeys(): ApiKeyRecord[] {
    return this.all('SELECT * FROM api_keys ORDER BY created_at').map((row) => this.toApiKey(row));
  }

  updateApiKeyScopes(id: string, scopes: string[]): void {
    this.run('UPDATE api_keys SET scopes = ? WHERE id = ?', JSON.stringify(scopes), id);
  }

  touchApiKey(id: string): void {
    this.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', nowIso(), id);
  }

  revokeApiKey(id: string): boolean {
    const existing = this.getApiKey(id);
    if (!existing || existing.revokedAt) return false;
    this.run('UPDATE api_keys SET revoked_at = ? WHERE id = ?', nowIso(), id);
    return true;
  }

  // ---------------------------------------------------------------- sessions

  private toSession(row: Row): SessionRecord {
    return {
      id: str(row.id),
      status: str(row.status),
      driver: str(row.driver),
      config: json<Record<string, unknown>>(row.config, {}),
      tags: json<string[]>(row.tags, []),
      headless: bool(row.headless),
      recording: bool(row.recording),
      proxy: bool(row.proxy),
      profileName: strOrNull(row.profile_name),
      apiKeyId: strOrNull(row.api_key_id),
      pid: row.pid == null ? null : Number(row.pid),
      createdAt: str(row.created_at),
      readyAt: strOrNull(row.ready_at),
      endedAt: strOrNull(row.ended_at),
      endReason: strOrNull(row.end_reason),
      error: strOrNull(row.error),
    };
  }

  insertSession(
    record: Pick<
      SessionRecord,
      | 'id'
      | 'status'
      | 'driver'
      | 'config'
      | 'tags'
      | 'headless'
      | 'recording'
      | 'proxy'
      | 'profileName'
      | 'apiKeyId'
      | 'createdAt'
    >,
  ): void {
    this.run(
      `INSERT INTO sessions (id, status, driver, config, tags, headless, recording, proxy, profile_name, api_key_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.status,
      record.driver,
      JSON.stringify(record.config),
      JSON.stringify(record.tags),
      record.headless ? 1 : 0,
      record.recording ? 1 : 0,
      record.proxy ? 1 : 0,
      record.profileName,
      record.apiKeyId,
      record.createdAt,
    );
  }

  updateSession(
    id: string,
    patch: Partial<
      Pick<
        SessionRecord,
        'status' | 'tags' | 'pid' | 'readyAt' | 'endedAt' | 'endReason' | 'error' | 'profileName' | 'config'
      >
    >,
  ): void {
    const sets: string[] = [];
    const params: Sql[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = SESSION_COLUMNS[key];
      if (!column || value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(
        value !== null && typeof value === 'object' ? JSON.stringify(value) : (value as Sql),
      );
    }
    if (sets.length === 0) return;
    this.run(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.get('SELECT * FROM sessions WHERE id = ?', id);
    return row ? this.toSession(row) : undefined;
  }

  listSessions(filter: SessionListFilter = {}): SessionRecord[] {
    const where: string[] = [];
    const params: Sql[] = [];
    if (filter.activeOnly) where.push("status NOT IN ('terminated', 'failed')");
    if (filter.statuses?.length) {
      where.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter.createdFrom) {
      where.push('created_at >= ?');
      params.push(filter.createdFrom);
    }
    if (filter.createdTo) {
      where.push('created_at <= ?');
      params.push(filter.createdTo);
    }
    if (filter.proxy !== undefined) {
      where.push('proxy = ?');
      params.push(filter.proxy ? 1 : 0);
    }
    if (filter.profileName) {
      where.push("LOWER(COALESCE(profile_name, '')) LIKE ?");
      params.push(`%${filter.profileName.toLowerCase()}%`);
    }
    const sql = `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, id ASC`;
    let sessions = this.all(sql, ...params).map((row) => this.toSession(row));
    if (filter.tags?.length) {
      const wanted = filter.tags;
      sessions = sessions.filter((session) => wanted.every((tag) => session.tags.includes(tag)));
    }
    if (filter.search?.length) {
      const terms = filter.search.map((term) => term.toLowerCase());
      sessions = sessions.filter((session) =>
        terms.some((term) => session.tags.some((tag) => tag.toLowerCase().includes(term))),
      );
    }
    return sessions;
  }

  addSessionEvent(sessionId: string, type: string, data?: unknown): void {
    this.run(
      'INSERT INTO session_events (session_id, at, type, data) VALUES (?, ?, ?, ?)',
      sessionId,
      nowIso(),
      type,
      data === undefined ? null : JSON.stringify(data),
    );
  }

  listSessionEvents(sessionId: string): SessionEventRecord[] {
    return this.all('SELECT * FROM session_events WHERE session_id = ? ORDER BY id', sessionId).map((row) => ({
      id: Number(row.id),
      sessionId: str(row.session_id),
      at: str(row.at),
      type: str(row.type),
      data: json<unknown>(row.data, null),
    }));
  }

  // ---------------------------------------------------------- async requests

  private toAsyncRequest(row: Row): AsyncRequestRecord {
    return {
      id: str(row.id),
      sessionId: strOrNull(row.session_id),
      status: str(row.status),
      createdAt: str(row.created_at),
      completedAt: strOrNull(row.completed_at),
      error: strOrNull(row.error),
    };
  }

  insertAsyncRequest(id: string, sessionId: string | null): AsyncRequestRecord {
    this.run(
      'INSERT INTO async_requests (id, session_id, status, created_at) VALUES (?, ?, ?, ?)',
      id,
      sessionId,
      'pending',
      nowIso(),
    );
    return this.getAsyncRequest(id) as AsyncRequestRecord;
  }

  updateAsyncRequest(id: string, status: string, error?: string | null): void {
    const done = status === 'ready' || status === 'failed' || status === 'cancelled' || status === 'completed';
    this.run(
      'UPDATE async_requests SET status = ?, error = ?, completed_at = COALESCE(completed_at, ?) WHERE id = ?',
      status,
      error ?? null,
      done ? nowIso() : null,
      id,
    );
  }

  getAsyncRequest(id: string): AsyncRequestRecord | undefined {
    const row = this.get('SELECT * FROM async_requests WHERE id = ?', id);
    return row ? this.toAsyncRequest(row) : undefined;
  }

  // ------------------------------------------------------------------ tokens

  private toToken(row: Row): SessionTokenRecord {
    return {
      id: str(row.id),
      sessionId: str(row.session_id),
      scope: str(row.scope),
      tokenHash: str(row.token_hash),
      singleUse: bool(row.single_use),
      allowedIps: json<string[] | null>(row.allowed_ips, null),
      createdAt: str(row.created_at),
      expiresAt: str(row.expires_at),
      usedAt: strOrNull(row.used_at),
      revokedAt: strOrNull(row.revoked_at),
    };
  }

  insertSessionToken(record: Omit<SessionTokenRecord, 'usedAt' | 'revokedAt'>): void {
    this.run(
      `INSERT INTO session_tokens (id, session_id, scope, token_hash, single_use, allowed_ips, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      record.id,
      record.sessionId,
      record.scope,
      record.tokenHash,
      record.singleUse ? 1 : 0,
      record.allowedIps ? JSON.stringify(record.allowedIps) : null,
      record.createdAt,
      record.expiresAt,
    );
  }

  getSessionToken(id: string): SessionTokenRecord | undefined {
    const row = this.get('SELECT * FROM session_tokens WHERE id = ?', id);
    return row ? this.toToken(row) : undefined;
  }

  getSessionTokenByHash(hash: string): SessionTokenRecord | undefined {
    const row = this.get('SELECT * FROM session_tokens WHERE token_hash = ?', hash);
    return row ? this.toToken(row) : undefined;
  }

  listSessionTokens(sessionId: string): SessionTokenRecord[] {
    return this.all(
      'SELECT * FROM session_tokens WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
      sessionId,
    ).map((row) => this.toToken(row));
  }

  /** Atomically marks a single-use token as used. Returns false when it was already used. */
  consumeSessionToken(id: string): boolean {
    if (this.closed) return false;
    const result = this.db
      .prepare('UPDATE session_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL')
      .run(nowIso(), id);
    return Number(result.changes) === 1;
  }

  revokeSessionToken(id: string): void {
    this.run('UPDATE session_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', nowIso(), id);
  }

  revokeSessionTokens(sessionId: string): void {
    this.run(
      'UPDATE session_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE session_id = ?',
      nowIso(),
      sessionId,
    );
  }

  // ---------------------------------------------------------------- profiles

  private toProfile(row: Row): ProfileRecord {
    return {
      name: str(row.name),
      description: strOrNull(row.description),
      source: str(row.source),
      sessionId: strOrNull(row.session_id),
      status: str(row.status),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
    };
  }

  upsertProfile(record: Pick<ProfileRecord, 'name' | 'description' | 'source' | 'sessionId' | 'status'>): ProfileRecord {
    const now = nowIso();
    this.run(
      `INSERT INTO profiles (name, description, source, session_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         description = COALESCE(excluded.description, profiles.description),
         session_id = COALESCE(excluded.session_id, profiles.session_id),
         status = excluded.status,
         updated_at = excluded.updated_at`,
      record.name,
      record.description,
      record.source,
      record.sessionId,
      record.status,
      now,
      now,
    );
    return this.getProfile(record.name) as ProfileRecord;
  }

  getProfile(name: string): ProfileRecord | undefined {
    const row = this.get('SELECT * FROM profiles WHERE name = ?', name);
    return row ? this.toProfile(row) : undefined;
  }

  listProfiles(): ProfileRecord[] {
    return this.all('SELECT * FROM profiles ORDER BY created_at, name').map((row) => this.toProfile(row));
  }

  deleteProfile(name: string): void {
    this.run('DELETE FROM profiles WHERE name = ?', name);
  }

  // -------------------------------------------------------------- recordings

  private toRecording(row: Row): RecordingRecord {
    return {
      id: str(row.id),
      sessionId: str(row.session_id),
      isPrimary: bool(row.is_primary),
      status: str(row.status),
      frameCount: Number(row.frame_count ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      sizeBytes: Number(row.size_bytes ?? 0),
      createdAt: str(row.created_at),
      endedAt: strOrNull(row.ended_at),
    };
  }

  insertRecording(record: Pick<RecordingRecord, 'id' | 'sessionId' | 'isPrimary' | 'status' | 'createdAt'>): void {
    this.run(
      'INSERT INTO recordings (id, session_id, is_primary, status, created_at) VALUES (?, ?, ?, ?, ?)',
      record.id,
      record.sessionId,
      record.isPrimary ? 1 : 0,
      record.status,
      record.createdAt,
    );
  }

  updateRecording(
    id: string,
    patch: Partial<Pick<RecordingRecord, 'status' | 'frameCount' | 'durationMs' | 'sizeBytes' | 'endedAt'>>,
  ): void {
    const columns: Record<string, string> = {
      status: 'status',
      frameCount: 'frame_count',
      durationMs: 'duration_ms',
      sizeBytes: 'size_bytes',
      endedAt: 'ended_at',
    };
    const sets: string[] = [];
    const params: Sql[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column || value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(value as Sql);
    }
    if (sets.length === 0) return;
    this.run(`UPDATE recordings SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  getRecording(id: string): RecordingRecord | undefined {
    const row = this.get('SELECT * FROM recordings WHERE id = ?', id);
    return row ? this.toRecording(row) : undefined;
  }

  listRecordings(sessionId: string): RecordingRecord[] {
    return this.all('SELECT * FROM recordings WHERE session_id = ? ORDER BY created_at', sessionId).map((row) =>
      this.toRecording(row),
    );
  }

  deleteRecording(id: string): void {
    this.run('DELETE FROM recordings WHERE id = ?', id);
  }

  // ------------------------------------------------------------------- audit

  audit(event: {
    actor?: string | null;
    action: string;
    target?: string | null;
    remoteAddress?: string | null;
    detail?: unknown;
  }): void {
    this.run(
      'INSERT INTO audit_events (at, actor, action, target, remote_address, detail) VALUES (?, ?, ?, ?, ?, ?)',
      nowIso(),
      event.actor ?? null,
      event.action,
      event.target ?? null,
      event.remoteAddress ?? null,
      event.detail === undefined ? null : JSON.stringify(event.detail),
    );
  }

  /**
   * Removes audit events of one action recorded before `beforeIso`. Meant for
   * the events anyone can cause without an API key; what holders of a key did
   * is kept, and so are the events whose target is listed in `keepTargets`.
   */
  purgeAuditEvents(action: string, beforeIso: string, keepTargets: ReadonlySet<string> = new Set()): void {
    if (keepTargets.size === 0) {
      this.run('DELETE FROM audit_events WHERE action = ? AND actor IS NULL AND at < ?', action, beforeIso);
      return;
    }
    const candidates = this.all('SELECT id, target FROM audit_events WHERE action = ? AND actor IS NULL AND at < ?', action, beforeIso);
    for (const row of candidates) {
      if (row.target !== null && keepTargets.has(str(row.target))) continue;
      this.run('DELETE FROM audit_events WHERE id = ?', Number(row.id));
    }
  }

  listAuditEvents(limit = 200): AuditEventRecord[] {
    return this.all('SELECT * FROM audit_events ORDER BY id DESC LIMIT ?', limit).map((row) => ({
      id: Number(row.id),
      at: str(row.at),
      actor: strOrNull(row.actor),
      action: str(row.action),
      target: strOrNull(row.target),
      remoteAddress: strOrNull(row.remote_address),
      detail: json<unknown>(row.detail, null),
    }));
  }
}
