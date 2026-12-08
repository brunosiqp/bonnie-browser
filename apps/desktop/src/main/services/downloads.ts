import type { BrowserStore } from '@bonnie/browser-core';
import { app, shell, type DownloadItem, type Session } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { extname, join, parse } from 'node:path';
import type { DownloadEntry } from '../../shared/page-api';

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

export class DownloadManager {
  private readonly active = new Map<string, DownloadItem>();

  constructor(
    private readonly store: BrowserStore,
    private readonly notify: (filename: string, done: boolean) => void,
  ) {
    // Anything still marked as running belongs to a previous process.
    for (const record of this.store.downloads.list({ state: 'in-progress' })) {
      this.store.downloads.upsert({ id: record.id, state: 'interrupted' });
    }
  }

  attach(session: Session): void {
    session.on('will-download', (_event, item) => {
      const id = randomUUID();
      const path = uniquePath(app.getPath('downloads'), item.getFilename());
      item.setSavePath(path);
      this.active.set(id, item);
      const write = (state: 'in-progress' | 'paused' | 'completed' | 'cancelled' | 'interrupted'): void => {
        this.store.downloads.upsert({
          id,
          url: item.getURL(),
          filename: parse(path).base,
          path,
          mime: item.getMimeType(),
          totalBytes: item.getTotalBytes(),
          receivedBytes: item.getReceivedBytes(),
          state,
        });
      };
      write('in-progress');
      this.notify(parse(path).base, false);
      let last = 0;
      item.on('updated', (_e, state) => {
        if (Date.now() - last < 400) return;
        last = Date.now();
        write(state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'in-progress');
        this.notify(parse(path).base, false);
      });
      item.once('done', (_e, state) => {
        this.active.delete(id);
        write(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted');
        this.notify(parse(path).base, state === 'completed');
      });
    });
  }

  list(): DownloadEntry[] {
    return this.store.downloads.list({ limit: 200 }).map((record) => ({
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

  async open(id: string): Promise<void> {
    const record = this.store.downloads.get(id);
    if (record && existsSync(record.path)) await shell.openPath(record.path);
  }

  show(id: string): void {
    const record = this.store.downloads.get(id);
    if (record) shell.showItemInFolder(record.path);
  }

  remove(id: string): void {
    this.active.get(id)?.cancel();
    this.store.downloads.remove(id);
  }

  clear(): void {
    this.store.downloads.clear({ onlyFinished: true });
  }
}
