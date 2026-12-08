import type { Clock, Db } from './db.js';

export type BlockedKind = 'tracker' | 'ad' | (string & {});

export interface PrivacyDaySummary {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string;
  total: number;
  byKind: Record<string, number>;
}

export interface PrivacyDomainSummary {
  domain: string;
  total: number;
  byKind: Record<string, number>;
}

export interface PrivacySummary {
  /** First and last day covered, inclusive. */
  from: string;
  to: string;
  total: number;
  byKind: Record<string, number>;
  /** One entry per day in the range, oldest first, including empty days. */
  days: PrivacyDaySummary[];
  /** Domains with the most blocked requests first. */
  domains: PrivacyDomainSummary[];
}

/** Local calendar day of a timestamp as `YYYY-MM-DD`. */
export function localDay(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function daysBack(now: number, count: number): string[] {
  const base = new Date(now);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    // Noon avoids daylight-saving edges when stepping whole days.
    out.push(localDay(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i, 12).getTime()));
  }
  return out;
}

/** Daily counters of blocked requests per domain, feeding the privacy report. */
export class PrivacyStatsRepository {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  /** Counts blocked requests to `domain`. `at` defaults to now. */
  record(domain: string, kind: BlockedKind, count = 1, at?: number): void {
    const name = domain.trim().toLowerCase();
    if (!name || !(count > 0)) return;
    this.db.run(
      `INSERT INTO privacy_stats (day, domain, kind, count) VALUES (?, ?, ?, ?)
       ON CONFLICT(day, domain, kind) DO UPDATE SET count = count + excluded.count`,
      [localDay(at ?? this.now()), name, kind, Math.floor(count)],
    );
  }

  /** Totals for the last `days` local days, today included. */
  summary(days = 7): PrivacySummary {
    const range = daysBack(this.now(), Math.max(1, Math.floor(days)));
    const from = range[0]!;
    const to = range[range.length - 1]!;
    const rows = this.db.all<{ day: string; domain: string; kind: string; count: number }>(
      'SELECT day, domain, kind, count FROM privacy_stats WHERE day >= ? AND day <= ?',
      [from, to],
    );

    const byKind: Record<string, number> = {};
    const dayMap = new Map<string, PrivacyDaySummary>(range.map((day) => [day, { day, total: 0, byKind: {} }]));
    const domainMap = new Map<string, PrivacyDomainSummary>();
    let total = 0;
    for (const row of rows) {
      total += row.count;
      byKind[row.kind] = (byKind[row.kind] ?? 0) + row.count;
      const day = dayMap.get(row.day);
      if (day) {
        day.total += row.count;
        day.byKind[row.kind] = (day.byKind[row.kind] ?? 0) + row.count;
      }
      let domain = domainMap.get(row.domain);
      if (!domain) domainMap.set(row.domain, (domain = { domain: row.domain, total: 0, byKind: {} }));
      domain.total += row.count;
      domain.byKind[row.kind] = (domain.byKind[row.kind] ?? 0) + row.count;
    }
    return {
      from,
      to,
      total,
      byKind,
      days: [...dayMap.values()],
      domains: [...domainMap.values()].sort((a, b) => b.total - a.total || a.domain.localeCompare(b.domain)),
    };
  }

  /** Drops counters older than `keepDays` days. Returns the rows removed. */
  prune(keepDays = 90): number {
    const cutoff = daysBack(this.now(), Math.max(1, Math.floor(keepDays)))[0]!;
    return this.db.run('DELETE FROM privacy_stats WHERE day < ?', [cutoff]).changes;
  }

  clear(): void {
    this.db.run('DELETE FROM privacy_stats');
  }
}
