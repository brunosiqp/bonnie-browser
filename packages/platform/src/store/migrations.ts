import type { DatabaseSync } from 'node:sqlite';

/**
 * Ordered schema migrations. The index of the last applied migration (1-based)
 * is kept in `PRAGMA user_version`; never edit an entry that has shipped,
 * append a new one instead.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_prefix TEXT NOT NULL,
    scopes TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    driver TEXT NOT NULL,
    config TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    headless INTEGER NOT NULL DEFAULT 0,
    recording INTEGER NOT NULL DEFAULT 0,
    proxy INTEGER NOT NULL DEFAULT 0,
    profile_name TEXT,
    api_key_id TEXT,
    pid INTEGER,
    created_at TEXT NOT NULL,
    ready_at TEXT,
    ended_at TEXT,
    end_reason TEXT,
    error TEXT
  );
  CREATE INDEX sessions_created_at ON sessions (created_at);
  CREATE INDEX sessions_status ON sessions (status);

  CREATE TABLE session_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT
  );
  CREATE INDEX session_events_session ON session_events (session_id, id);

  CREATE TABLE async_requests (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    error TEXT
  );

  CREATE TABLE session_tokens (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    single_use INTEGER NOT NULL DEFAULT 0,
    allowed_ips TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX session_tokens_session ON session_tokens (session_id, created_at);

  CREATE TABLE profiles (
    name TEXT PRIMARY KEY,
    description TEXT,
    source TEXT NOT NULL DEFAULT 'session',
    session_id TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE recordings (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    frame_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    ended_at TEXT
  );
  CREATE INDEX recordings_session ON recordings (session_id);

  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT,
    action TEXT NOT NULL,
    target TEXT,
    remote_address TEXT,
    detail TEXT
  );
  CREATE INDEX audit_events_at ON audit_events (at);
  `,
];

export function migrate(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  let version = row?.user_version ?? 0;
  if (version > MIGRATIONS.length) {
    throw new Error(
      `Database schema version ${version} is newer than this build supports (${MIGRATIONS.length}).`,
    );
  }
  while (version < MIGRATIONS.length) {
    const sql = MIGRATIONS[version] as string;
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    version += 1;
  }
  return version;
}
