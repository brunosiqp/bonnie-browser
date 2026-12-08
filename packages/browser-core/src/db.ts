import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

export type SqlParams = SQLInputValue[] | Record<string, SQLInputValue>;

/** Thin typed wrapper over DatabaseSync with statement caching and nested transactions. */
export class Db {
  readonly raw: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.raw = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.raw.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  all<T>(sql: string, params: SqlParams = []): T[] {
    const statement = this.prepare(sql);
    const rows = Array.isArray(params) ? statement.all(...params) : statement.all(params);
    return rows as unknown as T[];
  }

  get<T>(sql: string, params: SqlParams = []): T | undefined {
    const statement = this.prepare(sql);
    const row = Array.isArray(params) ? statement.get(...params) : statement.get(params);
    return row as unknown as T | undefined;
  }

  run(sql: string, params: SqlParams = []): { changes: number; lastInsertRowid: number } {
    const statement = this.prepare(sql);
    const result = Array.isArray(params) ? statement.run(...params) : statement.run(params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Runs `fn` atomically. Nested calls use savepoints. */
  transaction<T>(fn: () => T): T {
    const name = `sp_${this.depth}`;
    this.raw.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    this.depth++;
    try {
      const result = fn();
      this.depth--;
      this.raw.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    } catch (err) {
      this.depth--;
      this.raw.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    }
  }

  close(): void {
    this.statements.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}

/** Escapes a user string for use inside a `LIKE ... ESCAPE '\'` pattern. */
export function likeContains(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

export type Clock = () => number;
