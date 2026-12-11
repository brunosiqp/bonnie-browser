import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import { ApiError } from '../errors.js';
import { SuccessResponseSchema } from '../schema/responses.js';
import { removeDir } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { type Db, parseJson, str, type Row } from './db.js';
import { receiveForm } from './multipart.js';
import { ZipError, extractZip } from './zip.js';

export interface ExtensionOptions {
  /** Largest ZIP accepted. Defaults to 50 MiB. */
  maxZipBytes?: number;
}

export interface ExtensionRecord {
  id: string;
  name: string;
  manifest: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export function ensureExtensionSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS extensions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      manifest TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

const ALL_URLS = '<all_urls>';
/** What `<all_urls>` is narrowed to: every web address, and nothing else. */
const WEB_URLS = '*://*/*';
const PATTERN_LISTS = ['permissions', 'host_permissions', 'optional_permissions', 'optional_host_permissions'];

function confinePatterns(value: unknown): { value: unknown; changed: boolean } {
  if (!Array.isArray(value)) return { value, changed: false };
  const kept: unknown[] = [];
  let changed = false;
  for (const entry of value) {
    if (typeof entry !== 'string') {
      kept.push(entry);
      continue;
    }
    const pattern = entry.trim();
    if (/^file:/i.test(pattern)) {
      changed = true;
      continue;
    }
    const narrowed = pattern.toLowerCase() === ALL_URLS ? WEB_URLS : entry;
    if (narrowed !== entry) changed = true;
    if (kept.includes(narrowed)) changed = true;
    else kept.push(narrowed);
  }
  return { value: kept, changed };
}

/**
 * Limits an extension manifest to the web. An extension loaded from the
 * command line is given access to local files wherever its manifest asks for
 * every address, so the manifest a session loads never asks for that: patterns
 * for local files are removed and `<all_urls>` becomes `*://*\/*`, in the
 * permission lists and in the match lists of content scripts. A content
 * script left without any address to run on is removed.
 */
export function confineExtensionManifest(manifest: Record<string, unknown>): { manifest: Record<string, unknown>; changed: boolean } {
  const result: Record<string, unknown> = { ...manifest };
  let changed = false;
  for (const key of PATTERN_LISTS) {
    const confined = confinePatterns(result[key]);
    if (confined.changed) {
      result[key] = confined.value;
      changed = true;
    }
  }
  const scripts = result['content_scripts'];
  if (Array.isArray(scripts)) {
    const kept: unknown[] = [];
    for (const script of scripts) {
      if (typeof script !== 'object' || script === null || Array.isArray(script)) {
        kept.push(script);
        continue;
      }
      const entry = script as Record<string, unknown>;
      const confined = confinePatterns(entry['matches']);
      if (!confined.changed) {
        kept.push(script);
        continue;
      }
      changed = true;
      if ((confined.value as unknown[]).length > 0) kept.push({ ...entry, matches: confined.value });
    }
    if (changed) result['content_scripts'] = kept;
  }
  return { manifest: changed ? result : manifest, changed };
}

function parseManifest(text: string): Record<string, unknown> {
  const manifest = JSON.parse(text.replace(/^﻿/, '')) as unknown;
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) throw new Error('not an object');
  return manifest as Record<string, unknown>;
}

/**
 * Unpacked browser extensions that sessions can ask for by id.
 *
 * Extensions are loaded with the `--load-extension` switch. Chromium, Edge and
 * Chrome for Testing honour it; recent branded Google Chrome builds ignore the
 * switch, in which case the session starts without the extension.
 */
export class ExtensionService {
  readonly maxZipBytes: number;
  readonly tmpDir: string;
  private readonly inUse = new Map<string, string[]>();

  constructor(
    private readonly db: Db,
    private readonly root: string,
    options: ExtensionOptions = {},
  ) {
    this.maxZipBytes = options.maxZipBytes ?? 50 * 1024 * 1024;
    this.tmpDir = path.join(root, '.incoming');
    ensureExtensionSchema(db);
  }

  async recover(): Promise<void> {
    await removeDir(this.tmpDir);
  }

  private toRecord(row: Row): ExtensionRecord {
    return {
      id: str(row.id),
      name: str(row.name),
      manifest: parseJson<Record<string, unknown>>(row.manifest, {}),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
    };
  }

  dir(id: string): string {
    return path.join(this.root, id);
  }

  list(): ExtensionRecord[] {
    return this.db.all('SELECT * FROM extensions ORDER BY created_at, id').map((row) => this.toRecord(row));
  }

  find(id: string): ExtensionRecord | undefined {
    const row = this.db.get('SELECT * FROM extensions WHERE id = ?', id);
    return row ? this.toRecord(row) : undefined;
  }

  get(id: string): ExtensionRecord {
    const record = this.find(id);
    if (!record) throw ApiError.notFound('Extension not found.');
    return record;
  }

  /** Unpacks an uploaded ZIP and registers it. The temporary file is always removed. */
  async create(name: string, zipPath: string): Promise<ExtensionRecord> {
    const id = newId();
    const dir = this.dir(id);
    try {
      if (!name || name.length > 255) throw ApiError.badRequest('The extension name must have 1 to 255 characters.');
      await extractZip(await readFile(zipPath), dir, { stripCommonRoot: true });
      let manifest: Record<string, unknown>;
      try {
        manifest = JSON.parse((await readFile(path.join(dir, 'manifest.json'), 'utf8')).replace(/^﻿/, '')) as Record<string, unknown>;
      } catch {
        throw ApiError.badRequest('The archive has no valid manifest.json at its root.');
      }
      if (
        typeof manifest !== 'object' ||
        manifest === null ||
        (manifest['manifest_version'] !== 2 && manifest['manifest_version'] !== 3) ||
        typeof manifest['name'] !== 'string' ||
        typeof manifest['version'] !== 'string'
      ) {
        throw ApiError.badRequest('manifest.json must declare manifest_version (2 or 3), name and version.');
      }
      // What is stored and loaded is the manifest limited to the web.
      const confined = confineExtensionManifest(manifest);
      if (confined.changed) {
        manifest = confined.manifest;
        await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
      }
      const now = new Date().toISOString();
      this.db.run(
        'INSERT INTO extensions (id, name, manifest, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        id,
        name,
        JSON.stringify(manifest),
        now,
        now,
      );
      return this.get(id);
    } catch (error) {
      await removeDir(dir);
      if (error instanceof ZipError) throw ApiError.badRequest(error.message);
      throw error;
    } finally {
      await rm(zipPath, { force: true }).catch(() => undefined);
    }
  }

  async remove(id: string): Promise<void> {
    this.get(id);
    for (const ids of this.inUse.values()) {
      if (ids.includes(id)) throw ApiError.conflict('The extension is in use by a running session.');
    }
    await removeDir(this.dir(id));
    this.db.run('DELETE FROM extensions WHERE id = ?', id);
  }

  /**
   * Makes sure the manifest on disk is limited to the web before it is loaded.
   * Extensions are confined when they are uploaded; this covers the ones that
   * were stored before that was the case.
   */
  private confineStored(id: string, dir: string): void {
    const file = path.join(dir, 'manifest.json');
    let manifest: Record<string, unknown>;
    try {
      manifest = parseManifest(readFileSync(file, 'utf8'));
    } catch {
      throw new ApiError(500, `The manifest of extension ${id} cannot be read.`);
    }
    const confined = confineExtensionManifest(manifest);
    if (!confined.changed) return;
    writeFileSync(file, JSON.stringify(confined.manifest, null, 2));
    this.db.run('UPDATE extensions SET manifest = ?, updated_at = ? WHERE id = ?', JSON.stringify(confined.manifest), new Date().toISOString(), id);
  }

  /** Command line switches that load the given extensions into a session. */
  launchArgs(sessionId: string, ids: string[]): string[] {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const dirs = unique.map((id) => {
      if (!this.find(id)) throw ApiError.notFound(`Extension ${id} not found.`);
      const dir = this.dir(id);
      // The switch takes a comma separated list and has no escaping.
      if (dir.includes(',')) throw new ApiError(500, 'Extensions cannot be loaded from a data directory whose path contains a comma.');
      this.confineStored(id, dir);
      return dir;
    });
    this.inUse.set(sessionId, unique);
    const list = dirs.join(',');
    return [
      `--load-extension=${list}`,
      `--disable-extensions-except=${list}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
    ];
  }

  release(sessionId: string): void {
    this.inUse.delete(sessionId);
  }
}

const TAG = 'Extensions';

const ExtensionSchema = z.object({
  id: z.string(),
  name: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function publicExtension(record: ExtensionRecord): Record<string, unknown> {
  return { id: record.id, name: record.name, manifest: record.manifest, createdAt: record.createdAt, updatedAt: record.updatedAt };
}

export function extensionRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/extensions',
      summary: 'Upload an extension (multipart/form-data: name, file as ZIP)',
      tag: TAG,
      scope: 'extensions:write',
      response: { schema: z.object({ data: ExtensionSchema }) },
      handler: async ({ raw, key }, { resources, store }) => {
        const { extensions } = resources;
        const form = await receiveForm(raw, { tmpDir: extensions.tmpDir, maxFileBytes: extensions.maxZipBytes, fileField: 'file' });
        if (!form.file) throw ApiError.badRequest('The form has no file.');
        const name = (form.fields['name'] ?? '').trim();
        const record = await extensions.create(name, form.file.tmpPath);
        store.audit({ actor: key?.id, action: 'extension.create', target: record.id, remoteAddress: raw.ip });
        return { data: publicExtension(record) };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/extensions',
      summary: 'List extensions',
      tag: TAG,
      scope: 'extensions:read',
      response: { schema: z.object({ data: z.array(ExtensionSchema) }) },
      handler: (_request, { resources }) => ({ data: resources.extensions.list().map(publicExtension) }),
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/extensions/:id',
      summary: 'Get an extension',
      tag: TAG,
      scope: 'extensions:read',
      // The fields are also repeated at the top level for clients that read them there.
      response: { schema: ExtensionSchema.extend({ data: ExtensionSchema }) },
      handler: ({ params }, { resources }) => {
        const extension = publicExtension(resources.extensions.get(params['id'] ?? ''));
        return { ...extension, data: extension };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/extensions/:id',
      summary: 'Delete an extension',
      tag: TAG,
      scope: 'extensions:write',
      response: { schema: SuccessResponseSchema },
      handler: async ({ params, key, raw }, { resources, store }) => {
        await resources.extensions.remove(params['id'] ?? '');
        store.audit({ actor: key?.id, action: 'extension.delete', target: params['id'], remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),
  ];
}
