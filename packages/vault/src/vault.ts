import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open as openFile, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const FILE_VERSION = 1;
const KEY_CHECK_AAD = 'bonnie-vault-key-check';
const KEY_CHECK_PLAINTEXT = 'bonnie-vault';

/** Source of the 32-byte master key. Implementations decide where it lives. */
export interface KeyProvider {
  load(): Promise<Buffer | null>;
  save(key: Buffer): Promise<void>;
}

/** Optional transformation applied to the key before it touches the disk. */
export interface KeyWrap {
  encrypt(plain: Buffer): Buffer;
  decrypt(wrapped: Buffer): Buffer;
}

export type VaultMeta = Record<string, unknown>;

export interface VaultEntryInfo {
  id: string;
  meta: VaultMeta;
  createdAt: number;
  updatedAt: number;
}

export class VaultError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VaultError';
  }
}

interface Sealed {
  nonce: string;
  data: string;
  tag: string;
}

interface StoredRecord extends Sealed {
  meta: VaultMeta;
  createdAt: number;
  updatedAt: number;
}

interface VaultFile {
  version: number;
  check: Sealed;
  records: Record<string, StoredRecord>;
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Writes a file through a temporary sibling followed by a rename. */
export async function writeFileAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await openFile(tmp, 'w', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  // Windows can transiently refuse a replace while another process scans the file.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

/** Keeps the master key in a file, optionally wrapped by an OS-level protector. */
export class FileKeyProvider implements KeyProvider {
  constructor(
    private readonly path: string,
    private readonly wrap?: KeyWrap,
  ) {}

  async load(): Promise<Buffer | null> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    const stored = Buffer.from(raw.trim(), 'base64');
    return this.wrap ? this.wrap.decrypt(stored) : stored;
  }

  async save(key: Buffer): Promise<void> {
    const stored = this.wrap ? this.wrap.encrypt(key) : key;
    await writeFileAtomic(this.path, stored.toString('base64'));
  }
}

/** Volatile key provider, useful for tests and ephemeral profiles. */
export class MemoryKeyProvider implements KeyProvider {
  constructor(private key: Buffer | null = null) {}

  async load(): Promise<Buffer | null> {
    return this.key ? Buffer.from(this.key) : null;
  }

  async save(key: Buffer): Promise<void> {
    this.key = Buffer.from(key);
  }
}

function seal(key: Buffer, aad: string, plaintext: Buffer): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    nonce: nonce.toString('base64'),
    data: data.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

function unseal(key: Buffer, aad: string, sealed: Sealed): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
}

function keyMatches(key: Buffer, file: VaultFile): boolean {
  try {
    return unseal(key, KEY_CHECK_AAD, file.check).toString('utf8') === KEY_CHECK_PLAINTEXT;
  } catch {
    return false;
  }
}

function parseVaultFile(raw: string, path: string): VaultFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new VaultError(`Vault file is not valid JSON: ${path}`, { cause: err });
  }
  const file = parsed as Partial<VaultFile> | null;
  if (!file || typeof file !== 'object' || file.version !== FILE_VERSION || !file.check || !file.records) {
    throw new VaultError(`Unsupported vault file format: ${path}`);
  }
  return file as VaultFile;
}

async function readVaultFile(path: string): Promise<VaultFile | null> {
  try {
    return parseVaultFile(await readFile(path, 'utf8'), path);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * Secret store backed by a single JSON file. Every record is sealed with
 * AES-256-GCM under a fresh random nonce, with the record id as associated
 * data so that ciphertexts cannot be swapped between ids.
 */
export class Vault {
  private key: Buffer | null = null;
  private records = new Map<string, StoredRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly rotatePath: string;

  constructor(
    private readonly path: string,
    private readonly keyProvider: KeyProvider,
  ) {
    this.rotatePath = `${path}.rotate`;
  }

  get isOpen(): boolean {
    return this.key !== null;
  }

  /** Loads (or creates) the master key and the vault file. Safe to call twice. */
  open(): Promise<void> {
    return this.exclusive(async () => {
      if (this.key) return;
      let key = await this.keyProvider.load();
      if (key && key.length !== KEY_BYTES) {
        throw new VaultError(`Master key must be ${KEY_BYTES} bytes`);
      }

      // A rotation that was interrupted leaves a fully re-encrypted file aside.
      // Adopt it only if the stored key is already the new one.
      const pending = await readVaultFile(this.rotatePath).catch(() => null);
      if (pending) {
        if (key && keyMatches(key, pending)) {
          await renameWithRetry(this.rotatePath, this.path);
        } else {
          await rm(this.rotatePath, { force: true });
        }
      }

      const file = await readVaultFile(this.path);
      if (!key) {
        if (file && Object.keys(file.records).length > 0) {
          throw new VaultError('Vault file exists but the master key is missing');
        }
        key = randomBytes(KEY_BYTES);
        await this.keyProvider.save(key);
      }
      if (file && !keyMatches(key, file)) {
        if (Object.keys(file.records).length > 0) {
          throw new VaultError('Master key does not match the vault file');
        }
      }
      this.records = new Map(Object.entries(file?.records ?? {}));
      this.key = key;
      if (!file || !keyMatches(key, file)) await this.persist(this.path, key, this.records);
    });
  }

  /** Stores a secret, replacing any previous value under the same id. */
  put(id: string, plaintext: string | Buffer, meta?: VaultMeta): Promise<void> {
    return this.exclusive(async () => {
      const key = this.requireKey();
      if (!id) throw new VaultError('Record id must not be empty');
      const now = Date.now();
      const previous = this.records.get(id);
      const bytes = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
      const next = new Map(this.records);
      next.set(id, {
        ...seal(key, id, bytes),
        meta: structuredClone(meta ?? previous?.meta ?? {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      });
      await this.persist(this.path, key, next);
      this.records = next;
    });
  }

  /** Returns the secret as UTF-8 text, or null when the id is unknown. */
  async get(id: string): Promise<string | null> {
    const bytes = await this.getBytes(id);
    return bytes ? bytes.toString('utf8') : null;
  }

  /** Returns the raw secret bytes, or null when the id is unknown. */
  getBytes(id: string): Promise<Buffer | null> {
    return this.exclusive(async () => {
      const key = this.requireKey();
      const record = this.records.get(id);
      if (!record) return null;
      try {
        return unseal(key, id, record);
      } catch (err) {
        throw new VaultError(`Record "${id}" failed authentication`, { cause: err });
      }
    });
  }

  /** Removes a record. Resolves to false when the id was not present. */
  delete(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const key = this.requireKey();
      if (!this.records.has(id)) return false;
      const next = new Map(this.records);
      next.delete(id);
      await this.persist(this.path, key, next);
      this.records = next;
      return true;
    });
  }

  has(id: string): boolean {
    this.requireKey();
    return this.records.has(id);
  }

  /** Lists metadata only; secret values are never included. */
  list(): VaultEntryInfo[] {
    this.requireKey();
    return [...this.records.entries()].map(([id, r]) => ({
      id,
      meta: structuredClone(r.meta),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  /** Generates a new master key and re-encrypts every record under it. */
  rotateKey(): Promise<void> {
    return this.exclusive(async () => {
      const oldKey = this.requireKey();
      const newKey = randomBytes(KEY_BYTES);
      const next = new Map<string, StoredRecord>();
      for (const [id, record] of this.records) {
        let plain: Buffer;
        try {
          plain = unseal(oldKey, id, record);
        } catch (err) {
          throw new VaultError(`Record "${id}" failed authentication`, { cause: err });
        }
        next.set(id, { ...record, ...seal(newKey, id, plain) });
      }
      // Stage the new file, switch the key, then promote the staged file.
      // open() resolves whichever step an interruption left behind.
      await this.persist(this.rotatePath, newKey, next);
      try {
        await this.keyProvider.save(newKey);
      } catch (err) {
        await rm(this.rotatePath, { force: true }).catch(() => undefined);
        throw err;
      }
      await renameWithRetry(this.rotatePath, this.path);
      this.key = newKey;
      this.records = next;
    });
  }

  /** Forgets the in-memory key. The vault can be opened again afterwards. */
  close(): Promise<void> {
    return this.exclusive(async () => {
      this.key?.fill(0);
      this.key = null;
      this.records = new Map();
    });
  }

  private requireKey(): Buffer {
    if (!this.key) throw new VaultError('Vault is not open');
    return this.key;
  }

  private async persist(path: string, key: Buffer, records: Map<string, StoredRecord>): Promise<void> {
    const file: VaultFile = {
      version: FILE_VERSION,
      check: seal(key, KEY_CHECK_AAD, Buffer.from(KEY_CHECK_PLAINTEXT, 'utf8')),
      records: Object.fromEntries(records),
    };
    await writeFileAtomic(path, JSON.stringify(file));
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
