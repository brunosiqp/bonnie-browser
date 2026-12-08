import { randomUUID } from 'node:crypto';
import type { Vault } from '@bonnie/vault';
import type { Clock, Db } from './db.js';

export interface PasswordEntry {
  id: string;
  origin: string;
  username: string;
  /** Vault record id that holds the password. */
  passwordRef: string;
  createdAt: number;
  updatedAt: number;
}

export interface SavePasswordInput {
  /** Any URL of the site; only its origin is kept. */
  origin: string;
  username: string;
  password: string;
}

const COLUMNS =
  'id, origin, username, password_ref AS passwordRef, created_at AS createdAt, updated_at AS updatedAt';

/** Reduces a URL to its origin; values that are not URLs are kept trimmed and lower-cased. */
export function normalizeOrigin(input: string): string {
  const text = input.trim();
  try {
    const url = new URL(text);
    if (url.origin !== 'null') return url.origin;
  } catch {
    // Not a URL; fall through.
  }
  return text.toLowerCase();
}

/**
 * Saved logins. The database row carries only a reference; the password
 * itself lives encrypted in the vault.
 */
export class PasswordsRepository {
  constructor(
    private readonly db: Db,
    private readonly vault: Vault | undefined,
    private readonly now: Clock,
  ) {}

  /** Saves a login, replacing the password of an existing origin/username pair. */
  async save(input: SavePasswordInput): Promise<PasswordEntry> {
    const vault = this.requireVault();
    const origin = normalizeOrigin(input.origin);
    const existing = this.db.get<PasswordEntry>(
      `SELECT ${COLUMNS} FROM passwords WHERE origin = ? AND username = ?`,
      [origin, input.username],
    );
    const id = existing?.id ?? randomUUID();
    const passwordRef = existing?.passwordRef ?? `password:${id}`;
    await vault.put(passwordRef, input.password, { kind: 'password', origin });
    const at = this.now();
    this.db.run(
      `INSERT INTO passwords (id, origin, username, password_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(origin, username) DO UPDATE SET updated_at = excluded.updated_at`,
      [id, origin, input.username, passwordRef, at, at],
    );
    return this.get(id)!;
  }

  get(id: string): PasswordEntry | null {
    return this.db.get<PasswordEntry>(`SELECT ${COLUMNS} FROM passwords WHERE id = ?`, [id]) ?? null;
  }

  /** Logins saved for the origin of the given URL. Passwords are not included. */
  findForOrigin(origin: string): PasswordEntry[] {
    return this.db.all<PasswordEntry>(
      `SELECT ${COLUMNS} FROM passwords WHERE origin = ? ORDER BY updated_at DESC, username`,
      [normalizeOrigin(origin)],
    );
  }

  /** Every saved login, without passwords. */
  list(): PasswordEntry[] {
    return this.db.all<PasswordEntry>(`SELECT ${COLUMNS} FROM passwords ORDER BY origin, username`);
  }

  /** Decrypts and returns the password, or null when the entry is unknown. */
  async reveal(id: string): Promise<string | null> {
    const entry = this.get(id);
    if (!entry) return null;
    return this.requireVault().get(entry.passwordRef);
  }

  async remove(id: string): Promise<boolean> {
    const entry = this.get(id);
    if (!entry) return false;
    this.db.run('DELETE FROM passwords WHERE id = ?', [id]);
    await this.requireVault().delete(entry.passwordRef);
    return true;
  }

  /** Removes every saved login and its vault record. Returns the count. */
  async clear(): Promise<number> {
    const entries = this.list();
    for (const entry of entries) await this.remove(entry.id);
    return entries.length;
  }

  private requireVault(): Vault {
    if (!this.vault) throw new Error('BrowserStore was opened without a vault; passwords are unavailable');
    if (!this.vault.isOpen) throw new Error('The vault must be opened before passwords can be used');
    return this.vault;
  }
}
