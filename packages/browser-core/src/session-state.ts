import type { Clock, Db } from './db.js';

export const MAX_CLOSED_TABS = 25;

export interface SessionNavigationEntry {
  url: string;
  title: string;
}

export interface SessionTab {
  url: string;
  title: string;
  pinned?: boolean;
  muted?: boolean;
  groupId?: string;
  faviconUrl?: string;
  /** Back/forward list, oldest first. */
  history?: SessionNavigationEntry[];
  historyIndex?: number;
  lastActiveAt?: number;
}

export interface SessionWindow {
  id?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  state?: 'normal' | 'maximized' | 'fullscreen' | 'minimized';
  activeTabIndex: number;
  tabs: SessionTab[];
}

export interface SessionSnapshot {
  windows: SessionWindow[];
  activeWindowIndex?: number;
}

export interface SavedSession extends SessionSnapshot {
  savedAt: number;
}

export interface ClosedTab {
  id: number;
  closedAt: number;
  tab: SessionTab;
  /** Window the tab was in, when known. */
  windowId?: string;
  /** Position the tab had in its window, when known. */
  index?: number;
}

const SESSION_KEY = 'last';

export class SessionStateRepository {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  /** Replaces the stored window/tab snapshot. */
  save(snapshot: SessionSnapshot): void {
    this.db.run(
      `INSERT INTO session_state (key, value, saved_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at`,
      [SESSION_KEY, JSON.stringify(snapshot), this.now()],
    );
  }

  /** The last saved snapshot, or null when none exists or it is unreadable. */
  load(): SavedSession | null {
    const row = this.db.get<{ value: string; saved_at: number }>(
      'SELECT value, saved_at FROM session_state WHERE key = ?',
      [SESSION_KEY],
    );
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as SessionSnapshot;
      if (!parsed || !Array.isArray(parsed.windows)) return null;
      return { ...parsed, savedAt: row.saved_at };
    } catch {
      return null;
    }
  }

  clear(): void {
    this.db.run('DELETE FROM session_state WHERE key = ?', [SESSION_KEY]);
  }

  /** Remembers a closed tab, keeping only the most recent MAX_CLOSED_TABS. */
  pushClosedTab(tab: SessionTab, context: { windowId?: string; index?: number } = {}): ClosedTab {
    return this.db.transaction(() => {
      const closedAt = this.now();
      const data = JSON.stringify({ tab, windowId: context.windowId, index: context.index });
      const id = this.db.run('INSERT INTO closed_tabs (closed_at, data) VALUES (?, ?)', [closedAt, data])
        .lastInsertRowid;
      this.db.run('DELETE FROM closed_tabs WHERE id NOT IN (SELECT id FROM closed_tabs ORDER BY id DESC LIMIT ?)', [
        MAX_CLOSED_TABS,
      ]);
      return { id, closedAt, ...(JSON.parse(data) as Omit<ClosedTab, 'id' | 'closedAt'>) };
    });
  }

  /** Most recently closed first. */
  recentlyClosed(limit = MAX_CLOSED_TABS): ClosedTab[] {
    return this.db
      .all<{ id: number; closed_at: number; data: string }>(
        'SELECT id, closed_at, data FROM closed_tabs ORDER BY id DESC LIMIT ?',
        [Math.max(0, Math.floor(limit))],
      )
      .map((row) => ({
        id: row.id,
        closedAt: row.closed_at,
        ...(JSON.parse(row.data) as Omit<ClosedTab, 'id' | 'closedAt'>),
      }));
  }

  /**
   * Takes a closed tab off the list so it can be reopened: the given id, or
   * the most recently closed one. Returns null when there is nothing to take.
   */
  popClosedTab(id?: number): ClosedTab | null {
    return this.db.transaction(() => {
      const list = this.recentlyClosed();
      const entry = id === undefined ? list[0] : list.find((item) => item.id === id);
      if (!entry) return null;
      this.db.run('DELETE FROM closed_tabs WHERE id = ?', [entry.id]);
      return entry;
    });
  }

  clearClosedTabs(): void {
    this.db.run('DELETE FROM closed_tabs');
  }
}
