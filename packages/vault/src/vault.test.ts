import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileKeyProvider, MemoryKeyProvider, Vault, VaultError } from './vault.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bonnie-vault-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeVault(): Vault {
  return new Vault(join(dir, 'vault.json'), new FileKeyProvider(join(dir, 'vault.key')));
}

describe('Vault', () => {
  it('stores and returns secrets across instances', async () => {
    const a = makeVault();
    await a.open();
    await a.put('login:1', 'synthetic-pass-one', { label: 'Example' });
    await a.put('login:2', 'synthetic-pass-two');

    const b = makeVault();
    await b.open();
    expect(await b.get('login:1')).toBe('synthetic-pass-one');
    expect(await b.get('login:2')).toBe('synthetic-pass-two');
    expect(await b.get('missing')).toBeNull();
  });

  it('never writes plaintext to disk and uses a fresh nonce per write', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'synthetic-plaintext-value');
    const first = JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8'));
    await vault.put('a', 'synthetic-plaintext-value');
    const raw = await readFile(join(dir, 'vault.json'), 'utf8');
    const second = JSON.parse(raw);

    expect(raw).not.toContain('synthetic-plaintext-value');
    expect(raw).not.toContain(Buffer.from('synthetic-plaintext-value').toString('base64'));
    expect(first.records.a.nonce).not.toBe(second.records.a.nonce);
    expect(first.records.a.data).not.toBe(second.records.a.data);
  });

  it('lists metadata only', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a', { kind: 'password' });
    const list = vault.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'a', meta: { kind: 'password' } });
    expect(JSON.stringify(list)).not.toContain('value-a');
  });

  it('keeps metadata and creation time when a value is replaced', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'v1', { kind: 'password' });
    const before = vault.list()[0]!;
    await vault.put('a', 'v2');
    const after = vault.list()[0]!;
    expect(after.meta).toEqual({ kind: 'password' });
    expect(after.createdAt).toBe(before.createdAt);
    expect(await vault.get('a')).toBe('v2');
  });

  it('deletes records', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a');
    expect(await vault.delete('a')).toBe(true);
    expect(await vault.delete('a')).toBe(false);
    expect(await vault.get('a')).toBeNull();
    expect(vault.has('a')).toBe(false);
  });

  it('binds ciphertext to the record id', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a');
    await vault.put('b', 'value-b');
    const path = join(dir, 'vault.json');
    const file = JSON.parse(await readFile(path, 'utf8'));
    file.records.b = { ...file.records.b, ...pick(file.records.a) };
    await writeFile(path, JSON.stringify(file));

    const reopened = makeVault();
    await reopened.open();
    await expect(reopened.get('b')).rejects.toBeInstanceOf(VaultError);
    expect(await reopened.get('a')).toBe('value-a');
  });

  it('detects tampering', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a');
    const path = join(dir, 'vault.json');
    const file = JSON.parse(await readFile(path, 'utf8'));
    const data = Buffer.from(file.records.a.data, 'base64');
    data[0] = data[0]! ^ 0xff;
    file.records.a.data = data.toString('base64');
    await writeFile(path, JSON.stringify(file));

    const reopened = makeVault();
    await reopened.open();
    await expect(reopened.get('a')).rejects.toBeInstanceOf(VaultError);
  });

  it('rejects a wrong master key', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a');
    const other = new Vault(join(dir, 'vault.json'), new MemoryKeyProvider(Buffer.alloc(32, 7)));
    await expect(other.open()).rejects.toBeInstanceOf(VaultError);
  });

  it('refuses to create a new key over existing records', async () => {
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a');
    const other = new Vault(join(dir, 'vault.json'), new MemoryKeyProvider());
    await expect(other.open()).rejects.toBeInstanceOf(VaultError);
  });

  it('rotates the master key', async () => {
    const keyPath = join(dir, 'vault.key');
    const vault = makeVault();
    await vault.open();
    await vault.put('a', 'value-a', { n: 1 });
    await vault.put('b', 'value-b');
    const oldKey = await readFile(keyPath, 'utf8');
    const oldFile = JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8'));

    await vault.rotateKey();

    expect(await readFile(keyPath, 'utf8')).not.toBe(oldKey);
    const newFile = JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8'));
    expect(newFile.records.a.data).not.toBe(oldFile.records.a.data);
    expect(await vault.get('a')).toBe('value-a');

    const reopened = makeVault();
    await reopened.open();
    expect(await reopened.get('a')).toBe('value-a');
    expect(await reopened.get('b')).toBe('value-b');
    expect(reopened.list().find((e) => e.id === 'a')?.meta).toEqual({ n: 1 });

    const stale = new Vault(join(dir, 'vault.json'), new MemoryKeyProvider(Buffer.from(oldKey, 'base64')));
    await expect(stale.open()).rejects.toBeInstanceOf(VaultError);
  });

  it('keeps the old data when saving the rotated key fails', async () => {
    const inner = new MemoryKeyProvider();
    let fail = false;
    const provider = {
      load: () => inner.load(),
      save: async (key: Buffer) => {
        if (fail) throw new Error('disk full');
        await inner.save(key);
      },
    };
    const vault = new Vault(join(dir, 'vault.json'), provider);
    await vault.open();
    await vault.put('a', 'value-a');
    fail = true;
    await expect(vault.rotateKey()).rejects.toThrow('disk full');
    expect(await vault.get('a')).toBe('value-a');

    const reopened = new Vault(join(dir, 'vault.json'), provider);
    await reopened.open();
    expect(await reopened.get('a')).toBe('value-a');
  });

  it('serialises concurrent writes and leaves no temporary files', async () => {
    const vault = makeVault();
    await vault.open();
    await Promise.all(Array.from({ length: 20 }, (_, i) => vault.put(`id-${i}`, `value-${i}`)));
    const reopened = makeVault();
    await reopened.open();
    expect(reopened.list()).toHaveLength(20);
    expect(await reopened.get('id-13')).toBe('value-13');
    expect((await readdir(dir)).sort()).toEqual(['vault.json', 'vault.key']);
  });

  it('stores binary values', async () => {
    const vault = makeVault();
    await vault.open();
    const bytes = Buffer.from([0, 255, 1, 254, 2]);
    await vault.put('bin', bytes);
    expect((await vault.getBytes('bin'))?.equals(bytes)).toBe(true);
  });

  it('throws when used before open', async () => {
    const vault = makeVault();
    expect(() => vault.list()).toThrow(VaultError);
    await expect(vault.put('a', 'b')).rejects.toBeInstanceOf(VaultError);
  });
});

describe('FileKeyProvider', () => {
  it('returns null when no key exists', async () => {
    expect(await new FileKeyProvider(join(dir, 'none.key')).load()).toBeNull();
  });

  it('applies the wrap on save and load', async () => {
    const wrap = {
      encrypt: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)),
      decrypt: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)),
    };
    const path = join(dir, 'wrapped.key');
    const key = Buffer.alloc(32, 9);
    await new FileKeyProvider(path, wrap).save(key);
    expect(Buffer.from(await readFile(path, 'utf8'), 'base64').equals(key)).toBe(false);
    expect((await new FileKeyProvider(path, wrap).load())?.equals(key)).toBe(true);
  });
});

function pick(record: { nonce: string; data: string; tag: string }) {
  return { nonce: record.nonce, data: record.data, tag: record.tag };
}
