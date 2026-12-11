import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const backend = { available: false };
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => backend.available,
    encryptString: (text: string) => Buffer.from(`wrapped(${text})`),
    decryptString: (data: Buffer) => /^wrapped\((.*)\)$/.exec(data.toString())![1]!,
  },
}));
// The backup copy needs an operating system helper; these tests run without one.
vi.mock('./system-exec', () => ({
  spawnSystemProgram: () => {
    throw new Error('not available in tests');
  },
}));

const { OsKeyProvider, formatKeyFile, parseKeyFile } = await import('./key-store');

describe('vault key protection state', () => {
  const key = Buffer.alloc(32, 7);

  function scratch(): { dir: string; keyPath: string; logs: string[]; provider: InstanceType<typeof OsKeyProvider> } {
    const dir = mkdtempSync(join(tmpdir(), 'bonnie-key-'));
    const logs: string[] = [];
    const keyPath = join(dir, 'vault.key');
    return { dir, keyPath, logs, provider: new OsKeyProvider(keyPath, join(dir, 'vault.json'), (line) => logs.push(line)) };
  }

  it('is flagged and logged when the key has to be stored without protection', async () => {
    backend.available = false;
    const { dir, keyPath, logs, provider } = scratch();
    try {
      expect(provider.unprotected).toBe(false);
      await provider.save(key);
      expect(provider.unprotected).toBe(true);
      expect(readFileSync(keyPath, 'utf8').startsWith('plain:')).toBe(true);
      expect(logs.filter((line) => /without operating system protection/.test(line))).toHaveLength(1);
      // Reading it back in a later run reports the same state.
      const later = new OsKeyProvider(keyPath, join(dir, 'vault.json'), (line) => logs.push(line));
      expect((await later.load())?.equals(key)).toBe(true);
      expect(later.unprotected).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is cleared once the key is wrapped', async () => {
    const { dir, keyPath, provider } = scratch();
    try {
      backend.available = false;
      await provider.save(key);
      backend.available = true;
      const later = new OsKeyProvider(keyPath, join(dir, 'vault.json'));
      expect((await later.load())?.equals(key)).toBe(true);
      expect(later.unprotected).toBe(false);
      expect(readFileSync(keyPath, 'utf8').startsWith('wrapped:')).toBe(true);
    } finally {
      backend.available = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a vault nobody can open is reset and reported', async () => {
    const { dir, keyPath, logs, provider } = scratch();
    try {
      backend.available = false;
      writeFileSync(keyPath, 'wrapped:AAAA');
      expect(await provider.load()).toBeNull();
      expect(provider.recovered).toBe('reset');
      expect(logs.join('\n')).toMatch(/has been reset/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('vault key backup copy', () => {
  const key = Buffer.alloc(32, 9);
  /** A wrapping for the current account that needs no helper. */
  const wrapping = {
    available: true,
    protect: async (base64: string) => `account(${base64})`,
    unprotect: async (wrapped: string) => /^account\((.*)\)$/.exec(wrapped)![1]!,
  };
  const none = {
    available: false,
    protect: vi.fn(async () => Promise.reject(new Error('not available'))),
    unprotect: vi.fn(async () => Promise.reject(new Error('not available'))),
  };

  function scratch(): { dir: string; keyPath: string; vaultPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'bonnie-key-'));
    return { dir, keyPath: join(dir, 'vault.key'), vaultPath: join(dir, 'vault.json') };
  }

  it('is written where the system wraps for the account, and opens the vault when the primary copy is lost', async () => {
    const { dir, keyPath, vaultPath } = scratch();
    try {
      backend.available = true;
      await new OsKeyProvider(keyPath, vaultPath, () => {}, wrapping).save(key);
      await vi.waitFor(() => expect(readFileSync(`${keyPath}.bak`, 'utf8')).toBe(`account(${key.toString('base64')})`));
      // The primary copy can no longer be unwrapped.
      writeFileSync(keyPath, 'wrapped:AAAA');
      const later = new OsKeyProvider(keyPath, vaultPath, () => {}, wrapping);
      expect((await later.load())?.equals(key)).toBe(true);
      expect(later.recovered).toBe('backup');
      expect(readFileSync(keyPath, 'utf8').startsWith('wrapped:')).toBe(true);
    } finally {
      backend.available = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is neither written nor read where the system has no such wrapping', async () => {
    const { dir, keyPath, vaultPath } = scratch();
    try {
      backend.available = true;
      await new OsKeyProvider(keyPath, vaultPath, () => {}, none).save(key);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(`${keyPath}.bak`)).toBe(false);
      // A copy left by another system is not trusted to open anything.
      writeFileSync(`${keyPath}.bak`, `account(${key.toString('base64')})`);
      writeFileSync(keyPath, 'wrapped:AAAA');
      const later = new OsKeyProvider(keyPath, vaultPath, () => {}, none);
      expect(await later.load()).toBeNull();
      expect(later.recovered).toBe('reset');
      expect(none.protect).not.toHaveBeenCalled();
      expect(none.unprotect).not.toHaveBeenCalled();
    } finally {
      backend.available = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('vault key file format', () => {
  it('marks how the payload is stored', () => {
    expect(formatKeyFile('wrapped', 'QUJD')).toBe('wrapped:QUJD');
    expect(formatKeyFile('plain', 'QUJD')).toBe('plain:QUJD');
  });

  it('reads both markers', () => {
    expect(parseKeyFile('wrapped:QUJD\n')).toEqual({ format: 'wrapped', payload: 'QUJD' });
    expect(parseKeyFile(' plain:QUJD ')).toEqual({ format: 'plain', payload: 'QUJD' });
  });

  it('reads a file from before the marker as legacy', () => {
    expect(parseKeyFile('QUJDREVGRw==\n')).toEqual({ format: 'legacy', payload: 'QUJDREVGRw==' });
  });

  it('never mistakes base64 for a marker', () => {
    // The base64 alphabet has no colon, so a payload cannot look like a marker.
    expect(parseKeyFile('plainQUJD').format).toBe('legacy');
  });
});
