import type { BrowserStore } from '@bonnie/browser-core';
import { app, shell, type DownloadItem, type Session } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { extname, join, parse } from 'node:path';
import { isExecutableFileName } from '../../shared/download-types';
import { t } from '../../shared/i18n';
import type { OriginMark } from '../../shared/origin-mark';
import type { DownloadEntry } from '../../shared/page-api';
import { hostOs } from '../os';
import { writeOriginMark } from './origin-mark';

const STATE_TO_PAGE: Record<string, DownloadEntry['state']> = {
  'in-progress': 'progressing',
  paused: 'paused',
  completed: 'completed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

function uniquePath(dir: string, filename: string): string {
  const { name } = parse(filename);
  const ext = extname(filename);
  let candidate = join(dir, filename);
  for (let i = 1; existsSync(candidate); i++) candidate = join(dir, `${name} (${i})${ext}`);
  return candidate;
}

/** Progress of one download, for whoever owns the session it runs in. */
export interface DownloadProgress {
  id: string;
  url: string;
  /** Name of the file as saved. */
  filename: string;
  totalBytes: number;
  receivedBytes: number;
  state: 'started' | 'in-progress' | 'completed' | 'cancelled';
  /** Set on completion when the file could not be marked as coming from the internet. */
  warning?: string;
}

/** How the downloads of one session are handled. */
export interface DownloadPolicy {
  /**
   * Whether downloads are listed in the downloads history of the profile. False for private
   * windows and agent sessions: the file is saved, the history never learns of it.
   */
  record: boolean;
  /** Where files are saved. Defaults to the downloads folder of the person. */
  directory?: () => string;
  /** Receives progress, for sessions that report their downloads elsewhere. */
  observe?: (progress: DownloadProgress) => void;
}

/**
 * The downloads of one owner: a user profile, with its list kept in the store of that user
 * profile, or an agent session, which has no store and never lists anything.
 */
export class DownloadManager {
  private readonly active = new Map<string, DownloadItem>();
  /** Downloads of this run whose origin mark could not be written, by id. */
  private readonly warnings = new Map<string, string>();

  constructor(
    private readonly store: BrowserStore | null,
    private readonly notify: (filename: string, done: boolean, recorded: boolean, warning: string | null) => void,
    private readonly log: (message: string) => void = () => {},
    /** Writes the origin mark of a file; does nothing on systems without one. Replaced in tests. */
    private readonly markFile: (path: string, mark: OriginMark) => unknown = (path, mark) => writeOriginMark(path, mark),
  ) {
    // Anything still marked as running belongs to a previous process.
    for (const record of this.store?.downloads.list({ state: 'in-progress' }) ?? []) {
      this.store?.downloads.upsert({ id: record.id, state: 'interrupted' });
    }
  }

  attach(session: Session, wanted: DownloadPolicy = { record: true }): void {
    const store = this.store;
    // Without a store there is no list to record in, whatever the policy asks for.
    const policy: DownloadPolicy = { ...wanted, record: wanted.record && store !== null };
    session.on('will-download', (_event, item, contents) => {
      const id = randomUUID();
      let pageUrl: string | null = null;
      try {
        pageUrl = contents && !contents.isDestroyed() ? contents.getURL() : null;
      } catch {
        /* the page is gone; the download carries on without a referrer */
      }
      const directory = policy.directory?.() ?? app.getPath('downloads');
      mkdirSync(directory, { recursive: true });
      const path = uniquePath(directory, item.getFilename());
      const filename = parse(path).base;
      item.setSavePath(path);
      if (policy.record) this.active.set(id, item);
      const write = (state: 'in-progress' | 'paused' | 'completed' | 'cancelled' | 'interrupted'): void => {
        if (!policy.record || !store) return;
        store.downloads.upsert({
          id,
          url: item.getURL(),
          filename,
          path,
          mime: item.getMimeType(),
          totalBytes: item.getTotalBytes(),
          receivedBytes: item.getReceivedBytes(),
          state,
        });
      };
      let warning: string | null = null;
      const report = (state: DownloadProgress['state']): void => {
        policy.observe?.({
          id,
          url: item.getURL(),
          filename,
          totalBytes: item.getTotalBytes(),
          receivedBytes: item.getReceivedBytes(),
          state,
          ...(warning ? { warning } : {}),
        });
      };
      write('in-progress');
      report('started');
      this.notify(filename, false, policy.record, null);
      let last = 0;
      item.on('updated', (_e, state) => {
        if (Date.now() - last < 400) return;
        last = Date.now();
        write(state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'in-progress');
        report('in-progress');
        this.notify(filename, false, policy.record, null);
      });
      item.once('done', (_e, state) => {
        this.active.delete(id);
        // The one place a download completes: the file is marked as coming from the internet
        // before anyone is told it is ready.
        if (state === 'completed') warning = this.mark(id, path, item, pageUrl, policy.record);
        write(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted');
        report(state === 'completed' ? 'completed' : 'cancelled');
        this.notify(filename, state === 'completed', policy.record, warning);
      });
    });
  }

  /**
   * Marks a finished download as coming from the internet. A failure leaves the file in place;
   * it is logged and returned as the warning shown with the download.
   */
  private mark(id: string, path: string, item: DownloadItem, pageUrl: string | null, recorded: boolean): string | null {
    try {
      const chain = item.getURLChain();
      // A download that stays out of the history (private window, agent session) leaves no
      // address on the file either: it is marked as coming from the internet, nothing more.
      this.markFile(path, recorded ? { url: chain[chain.length - 1] ?? item.getURL(), referrer: pageUrl } : { url: null, referrer: null });
      return null;
    } catch (error) {
      // The log names neither the file nor the site of a download that is not in the history.
      this.log(`download ${recorded ? id : '(not recorded)'}: the internet origin mark could not be written: ${error instanceof Error ? error.message : String(error)}`);
      const warning = t('downloads.warning.unmarked');
      if (recorded) this.warnings.set(id, warning);
      return warning;
    }
  }

  list(): DownloadEntry[] {
    return (this.store?.downloads.list({ limit: 200 }) ?? []).map((record) => ({
      ...(this.warnings.has(record.id) ? { warning: this.warnings.get(record.id)! } : {}),
      id: record.id,
      url: record.url,
      filename: record.filename,
      path: record.path,
      totalBytes: record.totalBytes,
      receivedBytes: record.receivedBytes,
      state: STATE_TO_PAGE[record.state] ?? 'interrupted',
      startedAt: record.startedAt,
    }));
  }

  cancel(id: string): void {
    this.active.get(id)?.cancel();
  }

  /**
   * Opens a finished download with its default application. A file that would run when opened
   * is not started from here: its folder is shown and the person decides. Returns what was done.
   */
  async open(id: string): Promise<'opened' | 'shown' | 'missing'> {
    const record = this.store?.downloads.get(id);
    if (!record || !existsSync(record.path)) return 'missing';
    if (isExecutableFileName(record.path)) {
      hostOs.downloads.showInFolder(record.path, shell);
      return 'shown';
    }
    await hostOs.downloads.open(record.path, shell);
    return 'opened';
  }

  show(id: string): void {
    const record = this.store?.downloads.get(id);
    if (record) hostOs.downloads.showInFolder(record.path, shell);
  }

  remove(id: string): void {
    this.warnings.delete(id);
    this.active.get(id)?.cancel();
    this.store?.downloads.remove(id);
  }

  clear(): void {
    this.store?.downloads.clear({ onlyFinished: true });
  }
}
