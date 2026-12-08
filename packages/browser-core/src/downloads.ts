import type { Clock, Db } from './db.js';

export type DownloadState = 'in-progress' | 'paused' | 'completed' | 'cancelled' | 'interrupted';

export interface DownloadRecord {
  id: string;
  url: string;
  filename: string;
  path: string;
  mime: string;
  totalBytes: number;
  receivedBytes: number;
  state: DownloadState;
  startedAt: number;
  endedAt: number | null;
}

export type DownloadUpsert = Pick<DownloadRecord, 'id'> & Partial<Omit<DownloadRecord, 'id'>>;

const COLUMNS = `id, url, filename, path, mime, total_bytes AS totalBytes, received_bytes AS receivedBytes,
  state, started_at AS startedAt, ended_at AS endedAt`;

const FINAL_STATES: DownloadState[] = ['completed', 'cancelled', 'interrupted'];

export class DownloadsRepository {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  get(id: string): DownloadRecord | null {
    return this.db.get<DownloadRecord>(`SELECT ${COLUMNS} FROM downloads WHERE id = ?`, [id]) ?? null;
  }

  /** Creates the record or merges the given fields into the existing one. */
  upsert(input: DownloadUpsert): DownloadRecord {
    return this.db.transaction(() => {
      const existing = this.get(input.id);
      const state = input.state ?? existing?.state ?? 'in-progress';
      const next: DownloadRecord = {
        id: input.id,
        url: input.url ?? existing?.url ?? '',
        filename: input.filename ?? existing?.filename ?? '',
        path: input.path ?? existing?.path ?? '',
        mime: input.mime ?? existing?.mime ?? '',
        totalBytes: input.totalBytes ?? existing?.totalBytes ?? 0,
        receivedBytes: input.receivedBytes ?? existing?.receivedBytes ?? 0,
        state,
        startedAt: input.startedAt ?? existing?.startedAt ?? this.now(),
        endedAt:
          input.endedAt !== undefined
            ? input.endedAt
            : FINAL_STATES.includes(state)
              ? (existing?.endedAt ?? this.now())
              : null,
      };
      this.db.run(
        `INSERT INTO downloads (id, url, filename, path, mime, total_bytes, received_bytes, state, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           url = excluded.url, filename = excluded.filename, path = excluded.path, mime = excluded.mime,
           total_bytes = excluded.total_bytes, received_bytes = excluded.received_bytes,
           state = excluded.state, started_at = excluded.started_at, ended_at = excluded.ended_at`,
        [
          next.id,
          next.url,
          next.filename,
          next.path,
          next.mime,
          next.totalBytes,
          next.receivedBytes,
          next.state,
          next.startedAt,
          next.endedAt,
        ],
      );
      return next;
    });
  }

  /** Newest first. */
  list(options: { limit?: number; state?: DownloadState } = {}): DownloadRecord[] {
    const limit = Math.max(0, Math.floor(options.limit ?? 1000));
    return options.state
      ? this.db.all<DownloadRecord>(
          `SELECT ${COLUMNS} FROM downloads WHERE state = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
          [options.state, limit],
        )
      : this.db.all<DownloadRecord>(`SELECT ${COLUMNS} FROM downloads ORDER BY started_at DESC, rowid DESC LIMIT ?`, [
          limit,
        ]);
  }

  /** Removes the record only; the downloaded file is left alone. */
  remove(id: string): boolean {
    return this.db.run('DELETE FROM downloads WHERE id = ?', [id]).changes > 0;
  }

  /** Removes all records, or only finished ones when `onlyFinished` is set. Returns the count. */
  clear(options: { onlyFinished?: boolean } = {}): number {
    return this.db.run(
      options.onlyFinished
        ? "DELETE FROM downloads WHERE state IN ('completed', 'cancelled', 'interrupted')"
        : 'DELETE FROM downloads',
    ).changes;
  }
}
