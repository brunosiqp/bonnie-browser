import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '../errors.js';
import { directorySize, removeDir } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { type Db, str, strOrNull, type Row, type Sql } from './db.js';
import { contentTypeOf, normalizeRelativePath, resolveInside } from './safe-path.js';

export interface VolumeOptions {
  /** Volumes that may exist at once. Defaults to 100. */
  maxVolumes?: number;
  /** Largest file accepted by the multipart upload. Defaults to 10 MiB. */
  maxUploadBytes?: number;
  /** Largest file accepted through a signed upload URL. Defaults to 5 GiB. */
  maxSignedUploadBytes?: number;
  /** Total size of one volume. Defaults to 20 GiB. */
  maxVolumeBytes?: number;
  /** Lifetime of signed upload and download URLs, in seconds. Defaults to 300. */
  signedUrlTtlSeconds?: number;
}

export type VolumeState = 'creating' | 'ready' | 'deleting' | 'deleted' | 'error';

export interface VolumeRecord {
  id: string;
  name: string;
  state: VolumeState;
  errorReason: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  deletedAt: string | null;
}

export interface VolumeEntry {
  path: string;
  type: 'file' | 'directory';
  size: number | null;
  lastModified: string | null;
  etag: string | null;
}

export interface VolumeFileInfo {
  path: string;
  size: number;
  etag: string | null;
  contentType: string | null;
  lastModified: string | null;
}

export const VOLUME_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function ensureVolumeSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS volumes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      error_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_used_at TEXT,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS volumes_name ON volumes (name);
  `);
}

const nowIso = (): string => new Date().toISOString();

function etagOf(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

/** Named directories that outlive sessions and can be mounted into them. */
export class VolumeService {
  readonly maxUploadBytes: number;
  readonly maxSignedUploadBytes: number;
  readonly signedUrlTtlSeconds: number;
  /** Scratch space for uploads in flight; a sibling of the volumes, never inside one. */
  readonly tmpDir: string;
  private readonly maxVolumes: number;
  private readonly maxVolumeBytes: number;
  private readonly mounts = new Map<string, { volumeId: string; readOnly: boolean }>();

  constructor(
    private readonly db: Db,
    private readonly root: string,
    options: VolumeOptions = {},
  ) {
    this.maxVolumes = options.maxVolumes ?? 100;
    this.maxUploadBytes = options.maxUploadBytes ?? 10 * 1024 * 1024;
    this.maxSignedUploadBytes = options.maxSignedUploadBytes ?? 5 * 1024 ** 3;
    this.maxVolumeBytes = options.maxVolumeBytes ?? 20 * 1024 ** 3;
    this.signedUrlTtlSeconds = options.signedUrlTtlSeconds ?? 300;
    this.tmpDir = path.join(root, '.incoming');
    ensureVolumeSchema(db);
  }

  /** Removes uploads that were interrupted by a previous run. */
  async recover(): Promise<void> {
    await removeDir(this.tmpDir);
  }

  // ------------------------------------------------------------- registry

  private toRecord(row: Row): VolumeRecord {
    return {
      id: str(row.id),
      name: str(row.name),
      state: str(row.state) as VolumeState,
      errorReason: strOrNull(row.error_reason),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
      lastUsedAt: strOrNull(row.last_used_at),
      deletedAt: strOrNull(row.deleted_at),
    };
  }

  dir(id: string): string {
    return path.join(this.root, id);
  }

  list(filter: { includeDeleted?: boolean; state?: VolumeState } = {}): VolumeRecord[] {
    const where: string[] = [];
    const params: Sql[] = [];
    if (!filter.includeDeleted && filter.state !== 'deleted') where.push('deleted_at IS NULL');
    if (filter.state) (where.push('state = ?'), params.push(filter.state));
    return this.db
      .all(`SELECT * FROM volumes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, id`, ...params)
      .map((row) => this.toRecord(row));
  }

  /** A volume that exists; deleted ones answer 404. */
  get(id: string): VolumeRecord {
    const row = this.db.get('SELECT * FROM volumes WHERE id = ? AND deleted_at IS NULL', id);
    if (!row) throw ApiError.notFound('Volume not found.');
    return this.toRecord(row);
  }

  getByName(name: string): VolumeRecord {
    const row = this.db.get('SELECT * FROM volumes WHERE name = ? AND deleted_at IS NULL', name);
    if (!row) throw ApiError.notFound('Volume not found.');
    return this.toRecord(row);
  }

  async create(name: string): Promise<VolumeRecord> {
    if (!VOLUME_NAME_PATTERN.test(name)) {
      throw ApiError.badRequest('A volume name may contain letters, digits, underscores and dashes, up to 64 characters.');
    }
    if (this.db.get('SELECT id FROM volumes WHERE name = ? AND deleted_at IS NULL', name)) {
      throw ApiError.conflict(`A volume named "${name}" already exists.`);
    }
    if (this.list().length >= this.maxVolumes) throw ApiError.conflict(`Volume limit reached (${this.maxVolumes}).`);
    const id = newId();
    const now = nowIso();
    await mkdir(this.dir(id), { recursive: true });
    this.db.run(
      "INSERT INTO volumes (id, name, state, created_at, updated_at) VALUES (?, ?, 'ready', ?, ?)",
      id,
      name,
      now,
      now,
    );
    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    this.get(id);
    if (this.isMounted(id)) throw ApiError.conflict('The volume is mounted by a running session.');
    await removeDir(this.dir(id));
    const now = nowIso();
    this.db.run("UPDATE volumes SET state = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?", now, now, id);
  }

  private touch(id: string): void {
    this.db.run('UPDATE volumes SET updated_at = ? WHERE id = ?', nowIso(), id);
  }

  // --------------------------------------------------------------- mounts

  /** Attaches a volume to a session. Returns the volume directory. */
  mount(sessionId: string, volumeId: string, readOnly: boolean): string {
    const volume = this.get(volumeId);
    if (volume.state !== 'ready') throw new ApiError(412, 'The volume is not ready.');
    this.mounts.set(sessionId, { volumeId, readOnly });
    this.db.run('UPDATE volumes SET last_used_at = ? WHERE id = ?', nowIso(), volumeId);
    return this.dir(volumeId);
  }

  unmount(sessionId: string): void {
    this.mounts.delete(sessionId);
  }

  mountOf(sessionId: string): { volumeId: string; readOnly: boolean; dir: string } | undefined {
    const mount = this.mounts.get(sessionId);
    return mount ? { ...mount, dir: this.dir(mount.volumeId) } : undefined;
  }

  isMounted(volumeId: string): boolean {
    for (const mount of this.mounts.values()) if (mount.volumeId === volumeId) return true;
    return false;
  }

  // ---------------------------------------------------------------- files

  private async walk(base: string, relative: string, recursive: boolean, out: VolumeEntry[]): Promise<void> {
    const entries = await readdir(path.join(base, ...relative.split('/').filter(Boolean)), { withFileTypes: true });
    for (const entry of entries) {
      // Links are never followed: they could point outside the volume.
      if (entry.isSymbolicLink()) continue;
      const entryPath = relative ? `${relative}/${entry.name}` : entry.name;
      const info = await stat(path.join(base, ...entryPath.split('/'))).catch(() => null);
      if (!info) continue;
      if (entry.isDirectory()) {
        out.push({ path: entryPath, type: 'directory', size: null, lastModified: info.mtime.toISOString(), etag: null });
        if (recursive) await this.walk(base, entryPath, true, out);
      } else if (entry.isFile()) {
        out.push({
          path: entryPath,
          type: 'file',
          size: info.size,
          lastModified: info.mtime.toISOString(),
          etag: etagOf(info.size, info.mtimeMs),
        });
      }
    }
  }

  private page<T>(items: T[], keyOf: (item: T) => string, cursor: string | null, limit: number): { items: T[]; next: string | null } {
    const sorted = [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
    const rest = cursor === null ? sorted : sorted.filter((item) => keyOf(item) > cursor);
    const slice = rest.slice(0, limit);
    return { items: slice, next: rest.length > limit ? keyOf(slice[slice.length - 1] as T) : null };
  }

  async listFiles(
    id: string,
    options: { path?: string; recursive?: boolean; cursor: string | null; limit: number },
  ): Promise<{ items: VolumeEntry[]; next: string | null }> {
    this.get(id);
    const folder = normalizeRelativePath(options.path ?? '', { allowEmpty: true });
    const full = await resolveInside(this.dir(id), folder, { allowEmpty: true });
    const info = await stat(full).catch(() => null);
    if (!info) throw ApiError.notFound('Folder not found.');
    if (!info.isDirectory()) throw ApiError.badRequest('The path is not a folder.');
    const entries: VolumeEntry[] = [];
    await this.walk(this.dir(id), folder, options.recursive ?? false, entries);
    return this.page(entries, (entry) => entry.path, options.cursor, options.limit);
  }

  /** Every path below `prefix`; folders carry a trailing slash. */
  async listPaths(
    id: string,
    options: { prefix?: string; cursor: string | null; limit: number },
  ): Promise<{ items: string[]; next: string | null }> {
    this.get(id);
    const entries: VolumeEntry[] = [];
    await this.walk(this.dir(id), '', true, entries);
    const prefix = (options.prefix ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    const paths = entries
      .map((entry) => (entry.type === 'directory' ? `${entry.path}/` : entry.path))
      .filter((entry) => entry.startsWith(prefix));
    return this.page(paths, (entry) => entry, options.cursor, options.limit);
  }

  async stat(id: string, relative: string): Promise<VolumeFileInfo & { full: string }> {
    this.get(id);
    const clean = normalizeRelativePath(relative);
    const full = await resolveInside(this.dir(id), clean);
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) throw ApiError.notFound('File not found.');
    return {
      full,
      path: clean,
      size: info.size,
      etag: etagOf(info.size, info.mtimeMs),
      contentType: contentTypeOf(clean),
      lastModified: info.mtime.toISOString(),
    };
  }

  /** Checks that `relative` may be written before any byte is received. */
  async prepareWrite(id: string, relative: string, overwrite: boolean, declaredSize?: number): Promise<string> {
    this.get(id);
    const clean = normalizeRelativePath(relative);
    const full = await resolveInside(this.dir(id), clean);
    const existing = await stat(full).catch(() => null);
    if (existing?.isDirectory()) throw ApiError.conflict('A folder exists at that path.');
    if (existing && !overwrite) throw ApiError.conflict('A file already exists at that path.');
    if (declaredSize !== undefined) await this.assertRoom(id, declaredSize);
    return clean;
  }

  private async assertRoom(id: string, incoming: number): Promise<void> {
    if ((await directorySize(this.dir(id))) + incoming > this.maxVolumeBytes) {
      throw new ApiError(413, `The volume would exceed its size limit of ${this.maxVolumeBytes} bytes.`);
    }
  }

  /** Moves a fully received temporary file into the volume. */
  async commitFile(id: string, relative: string, tmpPath: string, overwrite: boolean): Promise<VolumeFileInfo> {
    try {
      const size = (await stat(tmpPath)).size;
      const clean = await this.prepareWrite(id, relative, overwrite, size);
      const full = await resolveInside(this.dir(id), clean);
      await mkdir(path.dirname(full), { recursive: true });
      await rename(tmpPath, full);
      this.touch(id);
      const { full: _full, ...info } = await this.stat(id, clean);
      return info;
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async createDirectory(id: string, relative: string): Promise<string> {
    this.get(id);
    const clean = normalizeRelativePath(relative);
    const full = await resolveInside(this.dir(id), clean);
    const existing = await stat(full).catch(() => null);
    if (existing && !existing.isDirectory()) throw ApiError.conflict('A file exists at that path.');
    try {
      await mkdir(full, { recursive: true });
    } catch {
      throw ApiError.conflict('A file exists at that path.');
    }
    this.touch(id);
    return clean;
  }

  /** Deletes one file (`path`) or everything below a folder (`prefix`, with `recursive`). */
  async deleteFiles(id: string, options: { path?: string; prefix?: string; recursive?: boolean }): Promise<number> {
    this.get(id);
    if (options.path !== undefined && options.path !== '') {
      const info = await this.stat(id, options.path);
      await rm(info.full, { force: true });
      this.touch(id);
      return 1;
    }
    if (options.prefix === undefined) throw ApiError.badRequest('Either path or prefix is required.');
    if (!options.recursive) throw ApiError.badRequest('Deleting by prefix requires recursive=true.');
    const folder = normalizeRelativePath(options.prefix, { allowEmpty: true });
    const full = await resolveInside(this.dir(id), folder, { allowEmpty: true });
    const info = await stat(full).catch(() => null);
    if (!info) throw ApiError.notFound('Folder not found.');
    if (!info.isDirectory()) throw ApiError.badRequest('The prefix is not a folder; use path to delete a file.');
    const entries: VolumeEntry[] = [];
    await this.walk(this.dir(id), folder, true, entries);
    const count = entries.filter((entry) => entry.type === 'file').length;
    if (folder) await removeDir(full);
    else for (const entry of await readdir(full)) await rm(path.join(full, entry), { recursive: true, force: true });
    this.touch(id);
    return count;
  }
}
