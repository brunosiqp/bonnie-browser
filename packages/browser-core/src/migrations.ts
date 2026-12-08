import type { Db } from './db.js';
import { DEFAULT_SEARCH_ENGINES } from './search-engines.js';

type Migration = (db: Db) => void;

/** Ordered schema migrations. Index + 1 is the resulting `user_version`. Never edit a released entry. */
const MIGRATIONS: Migration[] = [
  (db) => {
    db.exec(`
      CREATE TABLE history_urls (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL DEFAULT '',
        visit_count INTEGER NOT NULL DEFAULT 0,
        last_visit_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE history_visits (
        id INTEGER PRIMARY KEY,
        url_id INTEGER NOT NULL REFERENCES history_urls(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        transition TEXT NOT NULL DEFAULT 'link'
      );
      CREATE INDEX history_visits_at ON history_visits(at);
      CREATE INDEX history_visits_url ON history_visits(url_id);

      CREATE TABLE bookmarks (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES bookmarks(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('folder', 'bookmark')),
        title TEXT NOT NULL DEFAULT '',
        url TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX bookmarks_parent ON bookmarks(parent_id, position);
      CREATE INDEX bookmarks_url ON bookmarks(url);
      INSERT INTO bookmarks (id, parent_id, kind, title, position, created_at, updated_at) VALUES
        ('bar', NULL, 'folder', 'Bookmarks bar', 0, 0, 0),
        ('other', NULL, 'folder', 'Other bookmarks', 1, 0, 0),
        ('reading-list', NULL, 'folder', 'Reading list', 2, 0, 0);

      CREATE TABLE downloads (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL DEFAULT '',
        filename TEXT NOT NULL DEFAULT '',
        path TEXT NOT NULL DEFAULT '',
        mime TEXT NOT NULL DEFAULT '',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'in-progress',
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE INDEX downloads_started ON downloads(started_at);

      CREATE TABLE passwords (
        id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        password_ref TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (origin, username)
      );

      CREATE TABLE site_permissions (
        origin TEXT NOT NULL,
        permission TEXT NOT NULL,
        value TEXT NOT NULL CHECK (value IN ('allow', 'block', 'ask')),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (origin, permission)
      );
      CREATE TABLE site_zoom (
        origin TEXT PRIMARY KEY,
        zoom REAL NOT NULL
      );

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE search_engines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        search_url TEXT NOT NULL,
        suggest_url TEXT,
        builtin INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE session_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        saved_at INTEGER NOT NULL
      );
      CREATE TABLE closed_tabs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        closed_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE privacy_stats (
        day TEXT NOT NULL,
        domain TEXT NOT NULL,
        kind TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, domain, kind)
      );
    `);
    DEFAULT_SEARCH_ENGINES.forEach((engine, position) => {
      db.run(
        'INSERT INTO search_engines (id, name, search_url, suggest_url, builtin, position) VALUES (?, ?, ?, ?, 1, ?)',
        [engine.id, engine.name, engine.searchUrl, engine.suggestUrl ?? null, position],
      );
    });
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Brings the database to the latest schema. Returns the resulting version. */
export function migrate(db: Db): number {
  const current = db.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0;
  if (current > MIGRATIONS.length) {
    throw new Error(`Database schema version ${current} is newer than supported version ${MIGRATIONS.length}`);
  }
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      MIGRATIONS[version]!(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
  return MIGRATIONS.length;
}
