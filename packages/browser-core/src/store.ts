import type { Vault } from '@bonnie/vault';
import { BookmarksRepository } from './bookmarks.js';
import { Db, type Clock } from './db.js';
import { DownloadsRepository } from './downloads.js';
import { HistoryRepository } from './history.js';
import { migrate } from './migrations.js';
import { PasswordsRepository } from './passwords.js';
import { PrivacyStatsRepository } from './privacy-stats.js';
import { SearchEnginesRepository } from './search-engines.js';
import { SessionStateRepository } from './session-state.js';
import { SettingsRepository } from './settings.js';
import { SiteSettingsRepository } from './site-settings.js';

export interface BrowserStoreOptions {
  /** Opened vault that holds saved passwords. Required only for `passwords`. */
  vault?: Vault;
  /** Clock override, Unix milliseconds. Defaults to Date.now. */
  now?: Clock;
}

/** The browser's persistent profile data, backed by one SQLite file. */
export class BrowserStore {
  readonly path: string;
  readonly schemaVersion: number;
  readonly history: HistoryRepository;
  readonly bookmarks: BookmarksRepository;
  readonly downloads: DownloadsRepository;
  readonly passwords: PasswordsRepository;
  readonly siteSettings: SiteSettingsRepository;
  readonly settings: SettingsRepository;
  readonly searchEngines: SearchEnginesRepository;
  readonly sessionState: SessionStateRepository;
  readonly privacyStats: PrivacyStatsRepository;
  private readonly db: Db;

  /** Opens (and migrates) the database at `path`, or an in-memory one for `:memory:`. */
  constructor(path: string, options: BrowserStoreOptions = {}) {
    const now = options.now ?? Date.now;
    this.path = path;
    this.db = new Db(path);
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.schemaVersion = migrate(this.db);
    } catch (err) {
      this.db.close();
      throw err;
    }
    this.history = new HistoryRepository(this.db, now);
    this.bookmarks = new BookmarksRepository(this.db, now);
    this.downloads = new DownloadsRepository(this.db, now);
    this.passwords = new PasswordsRepository(this.db, options.vault, now);
    this.siteSettings = new SiteSettingsRepository(this.db, now);
    this.settings = new SettingsRepository(this.db);
    this.searchEngines = new SearchEnginesRepository(this.db, this.settings);
    this.sessionState = new SessionStateRepository(this.db, now);
    this.privacyStats = new PrivacyStatsRepository(this.db, now);
  }

  static open(path: string, options?: BrowserStoreOptions): BrowserStore {
    return new BrowserStore(path, options);
  }

  /** Runs several repository calls atomically. `fn` must be synchronous. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  /** Flushes the write-ahead log into the main file and closes the database. */
  close(): void {
    if (!this.db.raw.isOpen) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best effort: closing still leaves a consistent database.
    }
    this.db.close();
  }
}
