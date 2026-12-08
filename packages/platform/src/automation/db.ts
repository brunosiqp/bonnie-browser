import type { DatabaseSync } from 'node:sqlite';

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

/**
 * Thin helper over the platform database for the automation modules. Each
 * module owns its tables and creates them with `CREATE TABLE IF NOT EXISTS`.
 * Calls made after the database was closed are ignored instead of throwing,
 * because background work may still settle during shutdown.
 */
export class Db {
  constructor(private readonly db: DatabaseSync) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, ...params: SqlValue[]): number {
    try {
      return Number(this.db.prepare(sql).run(...params).changes);
    } catch (error) {
      if (this.isClosed(error)) return 0;
      throw error;
    }
  }

  get(sql: string, ...params: SqlValue[]): SqlRow | undefined {
    try {
      return this.db.prepare(sql).get(...params) as SqlRow | undefined;
    } catch (error) {
      if (this.isClosed(error)) return undefined;
      throw error;
    }
  }

  all(sql: string, ...params: SqlValue[]): SqlRow[] {
    try {
      return this.db.prepare(sql).all(...params) as SqlRow[];
    } catch (error) {
      if (this.isClosed(error)) return [];
      throw error;
    }
  }

  private isClosed(error: unknown): boolean {
    return error instanceof Error && /not open|closed/i.test(error.message);
  }
}

export function parseJson<T>(value: SqlValue | undefined, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export const text = (value: SqlValue | undefined): string => (value == null ? '' : String(value));
export const textOrNull = (value: SqlValue | undefined): string | null => (value == null ? null : String(value));
export const flag = (value: SqlValue | undefined): boolean => Number(value ?? 0) !== 0;

/** Sink for platform events. The events module provides the real implementation. */
export interface EventSink {
  publish(type: string, payload: unknown): void;
}

export const NOOP_EVENT_SINK: EventSink = { publish: () => undefined };
