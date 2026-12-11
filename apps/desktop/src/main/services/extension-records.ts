import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What a verified install leaves behind for one store extension. */
export interface VerifiedRecord {
  /** Version of the package that was verified. */
  version: string;
  /** SHA-256 of the verified package file, in hex. */
  sha256: string;
  /** When the verified copy was installed, as an ISO date. */
  installedAt: string;
}

const FILE_NAME = 'verified.json';
const STORE_ID = /^[a-p]{32}$/;

/**
 * The list of store extensions whose signature was checked by this browser, kept in the
 * extensions directory outside every extension folder. Only a verified install adds to it,
 * so nothing inside a package or its folder can make a copy count as verified.
 */
export class VerifiedExtensions {
  constructor(private readonly dir: string) {}

  private get file(): string {
    return join(this.dir, FILE_NAME);
  }

  all(): Record<string, VerifiedRecord> {
    const records: Record<string, VerifiedRecord> = {};
    let parsed: unknown;
    try {
      if (!existsSync(this.file)) return records;
      parsed = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      // An unreadable list verifies nothing: stored copies are installed again.
      return records;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return records;
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = value as Partial<VerifiedRecord> | null;
      if (!STORE_ID.test(id) || typeof record !== 'object' || record === null) continue;
      if (typeof record.version !== 'string' || typeof record.installedAt !== 'string') continue;
      if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)) continue;
      records[id] = { version: record.version, sha256: record.sha256, installedAt: record.installedAt };
    }
    return records;
  }

  get(id: string): VerifiedRecord | null {
    return Object.hasOwn(this.all(), id) ? this.all()[id]! : null;
  }

  set(id: string, record: VerifiedRecord): void {
    if (!STORE_ID.test(id)) throw new Error('Not an extension ID.');
    this.write({ ...this.all(), [id]: record });
  }

  remove(id: string): void {
    const records = this.all();
    if (!Object.hasOwn(records, id)) return;
    delete records[id];
    this.write(records);
  }

  private write(records: Record<string, VerifiedRecord>): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(records, null, 2));
    renameSync(tmp, this.file);
  }
}

/**
 * True when the copy in a folder is the one a verified install recorded: the extension is in
 * the list and the manifest still carries the recorded version.
 */
export function matchesVerifiedRecord(record: VerifiedRecord | null, manifest: { version?: unknown } | null): boolean {
  return record !== null && manifest !== null && typeof manifest.version === 'string' && manifest.version === record.version;
}
