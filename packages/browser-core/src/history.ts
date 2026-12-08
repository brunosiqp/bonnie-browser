import { likeContains, type Clock, type Db } from './db.js';

export type VisitTransition = 'link' | 'typed' | 'bookmark' | 'reload' | 'form_submit' | 'generated' | 'other';

export interface VisitInput {
  url: string;
  title?: string;
  /** Unix time in milliseconds. Defaults to now. */
  at?: number;
  transition?: VisitTransition;
}

export interface HistoryVisit {
  id: number;
  url: string;
  title: string;
  at: number;
  transition: VisitTransition;
}

export interface HistoryEntry {
  url: string;
  title: string;
  visitCount: number;
  lastVisitAt: number;
  /** Visits weighted by recency and by how deliberate they were. */
  frecency: number;
}

const DAY_MS = 86_400_000;

// Each visit scores by age bucket; deliberate navigations count for more.
const FRECENCY_SQL = `COALESCE(SUM(
  (CASE
    WHEN :now - v.at <= ${4 * DAY_MS} THEN 100
    WHEN :now - v.at <= ${14 * DAY_MS} THEN 70
    WHEN :now - v.at <= ${31 * DAY_MS} THEN 50
    WHEN :now - v.at <= ${90 * DAY_MS} THEN 30
    ELSE 10
  END) *
  (CASE v.transition WHEN 'typed' THEN 2.0 WHEN 'bookmark' THEN 1.5 WHEN 'reload' THEN 0.25 ELSE 1.0 END)
), 0)`;

const ENTRY_COLUMNS = `u.url AS url, u.title AS title, u.visit_count AS visitCount,
  u.last_visit_at AS lastVisitAt, ${FRECENCY_SQL} AS frecency`;

export class HistoryRepository {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  /** Records one visit and returns it. */
  addVisit(visit: VisitInput): HistoryVisit {
    return this.db.transaction(() => this.insertVisit(visit));
  }

  /** Records many visits in one transaction (used by importers). Returns the count. */
  addVisits(visits: Iterable<VisitInput>): number {
    return this.db.transaction(() => {
      let count = 0;
      for (const visit of visits) {
        this.insertVisit(visit);
        count++;
      }
      return count;
    });
  }

  private insertVisit(visit: VisitInput): HistoryVisit {
    const at = Math.floor(visit.at ?? this.now());
    const title = visit.title ?? '';
    const transition = visit.transition ?? 'link';
    const row = this.db.get<{ id: number; title: string }>(
      `INSERT INTO history_urls (url, title, visit_count, last_visit_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(url) DO UPDATE SET
         visit_count = visit_count + 1,
         title = CASE WHEN excluded.title <> '' AND excluded.last_visit_at >= last_visit_at
                      THEN excluded.title
                      WHEN title = '' THEN excluded.title
                      ELSE title END,
         last_visit_at = MAX(last_visit_at, excluded.last_visit_at)
       RETURNING id, title`,
      [visit.url, title, at],
    )!;
    const result = this.db.run('INSERT INTO history_visits (url_id, at, transition) VALUES (?, ?, ?)', [
      row.id,
      at,
      transition,
    ]);
    return { id: result.lastInsertRowid, url: visit.url, title: row.title, at, transition };
  }

  /** Updates the title of a known URL, e.g. once the page reports it. */
  setTitle(url: string, title: string): boolean {
    return this.db.run('UPDATE history_urls SET title = ? WHERE url = ?', [title, url]).changes > 0;
  }

  /**
   * Finds URLs whose title or address contains every whitespace-separated
   * term of `query`, best frecency first.
   */
  search(query: string, limit = 20): HistoryEntry[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    const params: Record<string, string | number> = { now: this.now(), limit: Math.max(0, Math.floor(limit)) };
    const conditions = terms.map((term, i) => {
      params[`t${i}`] = likeContains(term);
      return `(u.url LIKE :t${i} ESCAPE '\\' OR u.title LIKE :t${i} ESCAPE '\\')`;
    });
    return this.db.all<HistoryEntry>(
      `SELECT ${ENTRY_COLUMNS}
       FROM history_urls u LEFT JOIN history_visits v ON v.url_id = u.id
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       GROUP BY u.id
       ORDER BY frecency DESC, u.last_visit_at DESC
       LIMIT :limit`,
      params,
    );
  }

  /** Individual visits, newest first. `before` is an exclusive upper bound. */
  recent(limit = 50, before?: number): HistoryVisit[] {
    return this.db.all<HistoryVisit>(
      `SELECT v.id AS id, u.url AS url, u.title AS title, v.at AS at, v.transition AS transition
       FROM history_visits v JOIN history_urls u ON u.id = v.url_id
       WHERE v.at < ?
       ORDER BY v.at DESC, v.id DESC
       LIMIT ?`,
      [before ?? Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(limit))],
    );
  }

  /** Most frecent http(s) URLs, for the start page. */
  topSites(limit = 8): HistoryEntry[] {
    return this.db.all<HistoryEntry>(
      `SELECT ${ENTRY_COLUMNS}
       FROM history_urls u JOIN history_visits v ON v.url_id = u.id
       WHERE u.url LIKE 'http://%' OR u.url LIKE 'https://%'
       GROUP BY u.id
       ORDER BY frecency DESC, u.last_visit_at DESC
       LIMIT :limit`,
      { now: this.now(), limit: Math.max(0, Math.floor(limit)) },
    );
  }

  get(url: string): HistoryEntry | null {
    return (
      this.db.get<HistoryEntry>(
        `SELECT ${ENTRY_COLUMNS}
         FROM history_urls u LEFT JOIN history_visits v ON v.url_id = u.id
         WHERE u.url = :url GROUP BY u.id`,
        { now: this.now(), url },
      ) ?? null
    );
  }

  /** Removes a URL and all of its visits. */
  deleteUrl(url: string): boolean {
    return this.db.run('DELETE FROM history_urls WHERE url = ?', [url]).changes > 0;
  }

  /** Removes visits with `from <= at <= to`. Returns the number of visits removed. */
  deleteRange(from: number, to: number): number {
    return this.db.transaction(() => {
      const affected = this.db.all<{ url_id: number }>(
        'SELECT DISTINCT url_id FROM history_visits WHERE at >= ? AND at <= ?',
        [from, to],
      );
      const removed = this.db.run('DELETE FROM history_visits WHERE at >= ? AND at <= ?', [from, to]).changes;
      for (const { url_id } of affected) {
        const stats = this.db.get<{ n: number; last: number | null }>(
          'SELECT COUNT(*) AS n, MAX(at) AS last FROM history_visits WHERE url_id = ?',
          [url_id],
        )!;
        if (stats.n === 0) this.db.run('DELETE FROM history_urls WHERE id = ?', [url_id]);
        else {
          this.db.run('UPDATE history_urls SET visit_count = ?, last_visit_at = ? WHERE id = ?', [
            stats.n,
            stats.last ?? 0,
            url_id,
          ]);
        }
      }
      return removed;
    });
  }

  clear(): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM history_visits');
      this.db.run('DELETE FROM history_urls');
    });
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM history_urls')!.n;
  }
}
