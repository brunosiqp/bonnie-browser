import type { DatabaseSync } from 'node:sqlite';

export type Sql = string | number | bigint | null | Uint8Array;
export type Row = Record<string, Sql>;

/**
 * Thin helper around the shared connection. Every call is a no-op once the
 * store was closed, so late timers and hooks never throw during shutdown.
 */
export class Db {
  constructor(
    private readonly db: DatabaseSync,
    private readonly isClosed: () => boolean,
  ) {}

  exec(sql: string): void {
    if (!this.isClosed()) this.db.exec(sql);
  }

  run(sql: string, ...params: Sql[]): number {
    if (this.isClosed()) return 0;
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  get(sql: string, ...params: Sql[]): Row | undefined {
    if (this.isClosed()) return undefined;
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  all(sql: string, ...params: Sql[]): Row[] {
    if (this.isClosed()) return [];
    return this.db.prepare(sql).all(...params) as Row[];
  }
}

export const str = (value: Sql | undefined): string => (value == null ? '' : String(value));
export const strOrNull = (value: Sql | undefined): string | null => (value == null ? null : String(value));
export const num = (value: Sql | undefined): number => Number(value ?? 0);
export const numOrNull = (value: Sql | undefined): number | null => (value == null ? null : Number(value));
export const bool = (value: Sql | undefined): boolean => Number(value ?? 0) !== 0;

export function parseJson<T>(value: Sql | undefined, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
