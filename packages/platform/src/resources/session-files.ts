import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import type { ManagedSession } from '../engine/engine.js';
import { ApiError } from '../errors.js';
import { removeDir } from '../util/fs.js';
import type { EventBus } from './event-bus.js';
import { receiveForm } from './multipart.js';
import { normalizeRelativePath, resolveInside, safeFileName } from './safe-path.js';
import type { VolumeService } from './volumes.js';
import { createZip } from './zip.js';

export interface SessionFileOptions {
  /** Largest file accepted by the upload route. Defaults to 100 MiB. */
  maxUploadBytes?: number;
  /** Largest total size of a downloads archive. Defaults to 200 MiB. */
  maxArchiveBytes?: number;
  /** How long the downloads of an ended session are kept. Defaults to 7 days. */
  downloadRetentionMs?: number;
}

export interface SessionFileInfo {
  name: string;
  size: number;
}

interface FileState {
  uploadsDir: string;
  downloadsDir: string;
  /** The downloads directory is a mounted volume, shared with other files. */
  shared: boolean;
  /** Names of the files this session downloaded, by download id. */
  downloaded: Map<string, string>;
}

const PARTIAL_DOWNLOAD = /\.(crdownload|tmp)$/i;
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Files that go into a session (uploads, to be attached to file inputs) and
 * come out of it (downloads). Downloads land in a directory of their own per
 * session, or in the session's volume when one is mounted read-write, and stay
 * available after the session ended.
 */
export class SessionFileService {
  readonly maxUploadBytes: number;
  private readonly maxArchiveBytes: number;
  private readonly downloadRetentionMs: number;
  private readonly states = new Map<string, FileState>();

  constructor(
    private readonly downloadsRoot: string,
    private readonly volumes: VolumeService,
    private readonly bus: EventBus,
    options: SessionFileOptions = {},
  ) {
    this.maxUploadBytes = options.maxUploadBytes ?? 100 * 1024 * 1024;
    this.maxArchiveBytes = options.maxArchiveBytes ?? 200 * 1024 * 1024;
    this.downloadRetentionMs = options.downloadRetentionMs ?? 7 * 24 * 3600_000;
  }

  /** Drops the downloads of sessions that ended long ago. */
  async recover(): Promise<void> {
    const entries = await readdir(this.downloadsRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(this.downloadsRoot, entry.name);
      const info = await stat(full).catch(() => null);
      if (info && Date.now() - info.mtimeMs > this.downloadRetentionMs) await removeDir(full);
    }
  }

  private ownDir(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) throw ApiError.notFound('Session not found.');
    return path.join(this.downloadsRoot, sessionId);
  }

  /** Points the browser's downloads at the session's directory and tracks them. */
  async attach(session: ManagedSession): Promise<void> {
    const controller = session.controller;
    if (!controller) return;
    const mount = this.volumes.mountOf(session.id);
    const shared = Boolean(mount && !mount.readOnly);
    const state: FileState = {
      uploadsDir: path.join(session.workDir, 'uploads'),
      downloadsDir: shared && mount ? mount.dir : this.ownDir(session.id),
      shared,
      downloaded: new Map(),
    };
    await mkdir(state.downloadsDir, { recursive: true });
    this.states.set(session.id, state);
    if (this.states.size > 500) this.states.delete(this.states.keys().next().value as string);

    controller.client.onEvent((event) => {
      if (event.sessionId) return;
      if (event.method === 'Browser.downloadWillBegin') {
        state.downloaded.set(String(event.params['guid']), safeFileName(String(event.params['suggestedFilename'] ?? ''), 'download'));
      } else if (event.method === 'Browser.downloadProgress' && event.params['state'] === 'completed') {
        const name = state.downloaded.get(String(event.params['guid']));
        if (name) this.bus.publish('session.download.ready', { session_id: session.id, file_name: name });
      }
    });
    await controller.client
      .send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: state.downloadsDir, eventsEnabled: true })
      .catch(() => undefined);
  }

  /**
   * The directories of a session that a protocol client may name: where its
   * downloads are confined to, and the directories files for its file inputs
   * may come from, by the first segment of a session-relative path.
   */
  directories(session: ManagedSession): { downloadsDir: string; fileRoots: Record<string, string> } {
    const downloadsDir = this.states.get(session.id)?.downloadsDir ?? this.ownDir(session.id);
    const mount = this.volumes.mountOf(session.id);
    return {
      downloadsDir,
      fileRoots: {
        uploads: path.join(session.workDir, 'uploads'),
        'agent-files': path.join(session.workDir, 'agent-files'),
        downloads: downloadsDir,
        ...(mount ? { volume: mount.dir } : {}),
      },
    };
  }

  /** Moves a received file into the session's upload directory and returns where it is. */
  async saveUpload(session: ManagedSession, tmpPath: string, fileName: string): Promise<{ path: string; relativePath: string; name: string; size: number }> {
    const dir = path.join(session.workDir, 'uploads');
    await mkdir(dir, { recursive: true });
    const wanted = safeFileName(fileName, 'upload');
    let name = wanted;
    for (let attempt = 1; await stat(path.join(dir, name)).catch(() => null); attempt += 1) {
      const extension = path.extname(wanted);
      name = `${wanted.slice(0, wanted.length - extension.length)}-${attempt}${extension}`;
    }
    const target = path.join(dir, name);
    try {
      await rename(tmpPath, target);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { path: target, relativePath: `uploads/${name}`, name, size: (await stat(target)).size };
  }

  /** A file of the volume mounted by the session. */
  async volumeFile(sessionId: string, relative: string): Promise<{ path: string; relativePath: string; name: string; size: number }> {
    const mount = this.volumes.mountOf(sessionId);
    if (!mount) throw ApiError.badRequest('The session has no volume mounted.');
    const full = await resolveInside(mount.dir, relative);
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) throw ApiError.notFound('File not found in the volume.');
    return { path: full, relativePath: `volume/${normalizeRelativePath(relative)}`, name: path.basename(full), size: info.size };
  }

  private async files(sessionId: string): Promise<Array<SessionFileInfo & { full: string }>> {
    const state = this.states.get(sessionId);
    const dir = state?.downloadsDir ?? this.ownDir(sessionId);
    const wanted = state?.shared ? new Set(state.downloaded.values()) : null;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const files: Array<SessionFileInfo & { full: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || PARTIAL_DOWNLOAD.test(entry.name)) continue;
      if (wanted && !wanted.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const info = await stat(full).catch(() => null);
      if (info) files.push({ name: entry.name, size: info.size, full });
    }
    return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async listDownloads(sessionId: string): Promise<SessionFileInfo[]> {
    return (await this.files(sessionId)).map(({ name, size }) => ({ name, size }));
  }

  /** ZIP archive with every finished download of the session. */
  async archiveDownloads(sessionId: string): Promise<{ archive: Buffer; count: number }> {
    const files = await this.files(sessionId);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > this.maxArchiveBytes) {
      throw new ApiError(413, `The downloads add up to more than ${this.maxArchiveBytes} bytes; mount a volume to fetch them one by one.`);
    }
    const entries: Array<{ name: string; data: Buffer }> = [];
    for (const file of files) {
      // A name the archive format cannot carry is renamed rather than dropped.
      entries.push({ name: safeFileName(file.name, `download-${entries.length + 1}`), data: await readFile(file.full) });
    }
    return { archive: createZip(entries), count: entries.length };
  }
}

const TAG = 'Session Files';

export function sessionFileRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/uploads',
      summary:
        'Upload a file to a session (multipart/form-data: file or volume_path, optional selector of a file input). `file_path` is relative to the session and is what `DOM.setFileInputFiles` takes through the gateway',
      tag: TAG,
      scope: 'sessions:interact',
      response: {
        schema: z.object({
          data: z.object({
            status: z.literal('success'),
            message: z.string(),
            file_name: z.string(),
            file_path: z.string(),
            size: z.number().int(),
            attached: z.boolean(),
          }),
        }),
      },
      handler: async ({ params, raw, key }, { engine, resources, store }) => {
        const session = engine.requireReady(params['sessionId'] ?? '');
        const { files } = resources;
        const form = await receiveForm(raw, {
          tmpDir: path.join(session.workDir, 'incoming'),
          maxFileBytes: files.maxUploadBytes,
          fileField: 'file',
        });
        let saved: { path: string; relativePath: string; name: string; size: number };
        if (form.file) {
          saved = await files.saveUpload(session, form.file.tmpPath, form.file.filename);
        } else if (form.fields['volume_path']) {
          saved = await files.volumeFile(session.id, form.fields['volume_path']);
        } else {
          throw ApiError.badRequest('The form has neither a file nor a volume_path.');
        }
        const selector = form.fields['selector']?.trim();
        if (selector) await session.controller.setFileInputFiles(session.controller.requireActivePage(), selector, [saved.path]);
        engine.touch(session.id);
        store.audit({
          actor: key?.id,
          action: 'session.file.upload',
          target: session.id,
          remoteAddress: raw.ip,
          detail: { name: saved.name, size: saved.size },
        });
        return {
          data: {
            status: 'success',
            message: selector ? 'File uploaded and attached to the file input.' : 'File uploaded.',
            file_name: saved.name,
            // Relative to the session, never a location on the host.
            file_path: saved.relativePath,
            size: saved.size,
            attached: Boolean(selector),
          },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/downloads',
      summary: 'Download every file the session downloaded, as a ZIP archive',
      tag: TAG,
      // The files are what the session fetched: seeing them is seeing the session.
      scope: 'sessions:view',
      response: { contentTypes: ['application/zip'] },
      handler: async ({ params, reply }, { resources, store }) => {
        const id = params['session_id'] ?? '';
        if (!store.getSession(id)) throw ApiError.notFound('Session not found.');
        const { archive, count } = await resources.files.archiveDownloads(id);
        return reply
          .type('application/zip')
          .header('Content-Disposition', `attachment; filename="downloads-${id}.zip"`)
          .header('X-File-Count', String(count))
          .send(archive);
      },
    }),
  ];
}
