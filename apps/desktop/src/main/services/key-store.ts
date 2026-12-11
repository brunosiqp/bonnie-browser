import type { KeyProvider } from '@bonnie/vault';
import { safeStorage } from 'electron';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSystemProgram } from './system-exec';

/**
 * Stores the vault master key wrapped by the operating system.
 *
 * The primary copy is wrapped with `safeStorage`. On Windows its wrapping key lives in the
 * browser's "Local State" file, which Chromium writes lazily: a crash right after the first
 * launch can leave a wrapped key nobody can open again. A second copy, wrapped directly with
 * DPAPI for the current user, is written next to it and used when the primary one fails.
 * When neither opens, the unreadable vault is set aside and a fresh one is started.
 */
export class OsKeyProvider implements KeyProvider {
  /** Set when an unreadable vault had to be set aside during `load`. */
  recovered: 'backup' | 'reset' | null = null;
  /**
   * Set while the key sits on disk without being wrapped by the operating system, because no
   * encryption backend was available when it was read or written.
   */
  unprotected = false;

  constructor(
    private readonly keyPath: string,
    private readonly vaultPath: string,
    private readonly log: (message: string) => void = () => {},
  ) {}

  private get backupPath(): string {
    return `${this.keyPath}.bak`;
  }

  async load(): Promise<Buffer | null> {
    if (!existsSync(this.keyPath)) {
      const fromBackup = await this.loadBackup();
      if (fromBackup) await this.save(fromBackup);
      return fromBackup;
    }
    const { format, payload } = parseKeyFile(readFileSync(this.keyPath, 'utf8'));
    const stored = Buffer.from(payload, 'base64');
    if (format === 'plain') {
      // Written while no encryption backend was available: wrap it as soon as one is.
      if (safeStorage.isEncryptionAvailable()) this.writePrimary(stored);
      else this.markUnprotected();
      return stored;
    }
    // Files from before the format marker are wrapped when a backend exists and plain otherwise.
    if (format === 'legacy' && !safeStorage.isEncryptionAvailable()) {
      this.markUnprotected();
      return stored;
    }
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('no encryption backend is available for a wrapped key');
      const key = Buffer.from(safeStorage.decryptString(stored), 'base64');
      if (!existsSync(this.backupPath)) void this.saveBackup(key);
      return key;
    } catch (error) {
      this.log(`vault key could not be unwrapped: ${String(error)}`);
    }
    const fromBackup = await this.loadBackup();
    if (fromBackup) {
      this.recovered = 'backup';
      this.log('vault key restored from the backup copy');
      this.writePrimary(fromBackup);
      return fromBackup;
    }
    // Nothing can open this vault any more: keep the files for inspection and start over.
    const stamp = Date.now();
    for (const path of [this.keyPath, this.backupPath, this.vaultPath]) {
      try {
        if (existsSync(path)) renameSync(path, `${path}.unreadable-${stamp}`);
      } catch (error) {
        this.log(`could not set aside ${path}: ${String(error)}`);
      }
    }
    this.recovered = 'reset';
    this.log('vault was unreadable and has been reset');
    return null;
  }

  async save(key: Buffer): Promise<void> {
    this.writePrimary(key);
    void this.saveBackup(key);
  }

  private writePrimary(key: Buffer): void {
    const wrapped = safeStorage.isEncryptionAvailable();
    const stored = wrapped ? safeStorage.encryptString(key.toString('base64')) : key;
    writeFileSync(this.keyPath, formatKeyFile(wrapped ? 'wrapped' : 'plain', stored.toString('base64')), { mode: 0o600 });
    if (wrapped) this.unprotected = false;
    else this.markUnprotected();
  }

  private markUnprotected(): void {
    if (!this.unprotected) this.log('vault key is stored without operating system protection: no encryption backend is available');
    this.unprotected = true;
  }

  private async saveBackup(key: Buffer): Promise<void> {
    if (process.platform !== 'win32') return;
    try {
      const wrapped = await dpapi('Protect', key.toString('base64'));
      writeFileSync(this.backupPath, wrapped, { mode: 0o600 });
    } catch (error) {
      this.log(`vault key backup failed: ${String(error)}`);
    }
  }

  private async loadBackup(): Promise<Buffer | null> {
    if (process.platform !== 'win32' || !existsSync(this.backupPath)) return null;
    try {
      const plain = await dpapi('Unprotect', readFileSync(this.backupPath, 'utf8').trim());
      const key = Buffer.from(plain, 'base64');
      return key.length === 32 ? key : null;
    } catch (error) {
      this.log(`vault key backup could not be read: ${String(error)}`);
      return null;
    }
  }
}

export type KeyFileFormat = 'wrapped' | 'plain' | 'legacy';

/** The key file says how its payload is stored: `wrapped:<base64>` or `plain:<base64>`. */
export function formatKeyFile(format: 'wrapped' | 'plain', payload: string): string {
  return `${format}:${payload}`;
}

/** Files written before the marker existed hold the bare base64 payload. */
export function parseKeyFile(text: string): { format: KeyFileFormat; payload: string } {
  const match = /^(wrapped|plain):(.*)$/s.exec(text.trim());
  if (match) return { format: match[1] as 'wrapped' | 'plain', payload: match[2]!.trim() };
  return { format: 'legacy', payload: text.trim() };
}

/** Runs DPAPI for the current user. The value travels over stdin, never on the command line. */
function dpapi(operation: 'Protect' | 'Unprotect', base64: string): Promise<string> {
  const script =
    'Add-Type -AssemblyName System.Security;' +
    '$i=[Convert]::FromBase64String([Console]::In.ReadLine());' +
    `$o=[Security.Cryptography.ProtectedData]::${operation}($i,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);` +
    '[Console]::Out.Write([Convert]::ToBase64String($o))';
  return new Promise((resolve, reject) => {
    const child = spawnSystemProgram('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('timed out'));
    }, 15000);
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error(`exit code ${code}`));
    });
    child.stdin.end(`${base64}\n`);
  });
}
