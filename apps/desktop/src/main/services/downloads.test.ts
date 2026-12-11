import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { isExecutableFileName } from '../../shared/download-types';
import { zoneIdentifierText, type OriginMark } from '../../shared/origin-mark';

const scratch = mkdtempSync(join(tmpdir(), 'bonnie-downloads-test-'));
const shell = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() };
vi.mock('electron', () => ({ app: { getPath: () => join(scratch, 'personal') }, shell }));

const { DownloadManager } = await import('./downloads');

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fakeStore() {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    rows,
    downloads: {
      list: () => [...rows.values()],
      upsert: (row: { id: string }) => void rows.set(row.id, { ...rows.get(row.id), ...row }),
      get: (id: string) => rows.get(id),
      remove: (id: string) => void rows.delete(id),
      clear: () => rows.clear(),
    },
  };
}

function fakeItem(filename: string) {
  const item = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let savePath = '';
  Object.assign(item, {
    getFilename: () => filename,
    setSavePath: (path: string) => void (savePath = path),
    savePath: () => savePath,
    getURL: () => `https://start.example/${filename}`,
    getURLChain: () => [`https://start.example/${filename}`, `https://user:secret@files.example/${filename}#part`],
    getMimeType: () => 'application/octet-stream',
    getTotalBytes: () => 10,
    getReceivedBytes: () => 10,
    isPaused: () => false,
    cancel: vi.fn(),
  });
  return item as unknown as EventEmitter & { savePath(): string };
}

function download(manager: InstanceType<typeof DownloadManager>, policy: Parameters<InstanceType<typeof DownloadManager>['attach']>[1], filename: string) {
  const session = new EventEmitter();
  manager.attach(session as never, policy);
  const item = fakeItem(filename);
  session.emit('will-download', {}, item, { isDestroyed: () => false, getURL: () => 'https://page.example/list?q=1#top' });
  item.emit('updated', {}, 'progressing');
  item.emit('done', {}, 'completed');
  return item;
}

describe('download history', () => {
  beforeEach(() => vi.clearAllMocks());

  test('a download of the profile is saved to the downloads folder and recorded', () => {
    const store = fakeStore();
    const notify = vi.fn();
    const item = download(new DownloadManager(store as never, notify, vi.fn(), vi.fn()), { record: true }, 'report.pdf');
    expect(item.savePath()).toBe(join(scratch, 'personal', 'report.pdf'));
    expect([...store.rows.values()]).toMatchObject([{ filename: 'report.pdf', state: 'completed' }]);
    expect(notify).toHaveBeenLastCalledWith('report.pdf', true, true, null);
  });

  test('a download of a private window is saved but never recorded', () => {
    const store = fakeStore();
    const notify = vi.fn();
    const manager = new DownloadManager(store as never, notify, vi.fn(), vi.fn());
    const item = download(manager, { record: false }, 'private.pdf');
    expect(item.savePath()).toBe(join(scratch, 'personal', 'private.pdf'));
    expect(store.rows.size).toBe(0);
    expect(manager.list()).toEqual([]);
    expect(notify).toHaveBeenLastCalledWith('private.pdf', true, false, null);
  });

  test('a completed download of the profile is marked with its final address and the page it came from', () => {
    const mark = vi.fn();
    const item = download(new DownloadManager(fakeStore() as never, vi.fn(), vi.fn(), mark), { record: true, directory: () => join(scratch, 'marked') }, 'tool.zip');
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith(item.savePath(), { url: 'https://user:secret@files.example/tool.zip#part', referrer: 'https://page.example/list?q=1#top' });
  });

  test('a download that stays out of the history is marked without any address', () => {
    const mark = vi.fn();
    const item = download(new DownloadManager(fakeStore() as never, vi.fn(), vi.fn(), mark), { record: false, directory: () => join(scratch, 'marked-private') }, 'tool.zip');
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith(item.savePath(), { url: null, referrer: null });
    expect(zoneIdentifierText(mark.mock.calls[0]![1] as OriginMark)).toBe('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n');
  });

  test('a download that did not complete is not marked', () => {
    const mark = vi.fn();
    const manager = new DownloadManager(fakeStore() as never, vi.fn(), vi.fn(), mark);
    const session = new EventEmitter();
    manager.attach(session as never, { record: true });
    const item = fakeItem('half.zip');
    session.emit('will-download', {}, item, null);
    item.emit('done', {}, 'cancelled');
    expect(mark).not.toHaveBeenCalled();
  });

  test('a mark that cannot be written is logged and shown with the download, and the file stays', () => {
    const store = fakeStore();
    const notify = vi.fn();
    const logs: string[] = [];
    const seen: (string | undefined)[] = [];
    const failing = () => {
      throw new Error('EPERM: operation not permitted');
    };
    const manager = new DownloadManager(store as never, notify, (line) => logs.push(line), failing);
    download(manager, { record: true, observe: (progress) => seen.push(progress.warning) }, 'unmarked.zip');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/origin mark could not be written: EPERM/);
    expect(manager.list()).toMatchObject([{ filename: 'unmarked.zip', state: 'completed', warning: expect.stringMatching(/could not be marked/) }]);
    expect(notify).toHaveBeenLastCalledWith('unmarked.zip', true, true, expect.stringMatching(/could not be marked/));
    expect(seen.at(-1)).toMatch(/could not be marked/);
    // A download outside the history is logged without its name.
    download(manager, { record: false }, 'private-unmarked.zip');
    expect(logs[1]).not.toMatch(/private-unmarked/);
    expect(notify).toHaveBeenLastCalledWith('private-unmarked.zip', true, false, expect.stringMatching(/could not be marked/));
  });

  test('a download of an agent session lands in the directory of the session and is reported to it only', () => {
    const store = fakeStore();
    const seen: string[] = [];
    const directory = join(scratch, 'session-1');
    const manager = new DownloadManager(store as never, vi.fn(), vi.fn(), vi.fn());
    const item = download(manager, { record: false, directory: () => directory, observe: (progress) => seen.push(`${progress.state}:${progress.filename}`) }, 'data.csv');
    expect(item.savePath()).toBe(join(directory, 'data.csv'));
    expect(store.rows.size).toBe(0);
    expect(seen).toEqual(['started:data.csv', 'in-progress:data.csv', 'completed:data.csv']);
    // A second file of the same name does not replace the first.
    writeFileSync(join(directory, 'data.csv'), 'x');
    expect(download(manager, { record: false, directory: () => directory }, 'data.csv').savePath()).toBe(join(directory, 'data (1).csv'));
  });
});

describe('opening a download', () => {
  beforeEach(() => vi.clearAllMocks());

  const withFile = (name: string) => {
    const store = fakeStore();
    const path = join(scratch, name);
    writeFileSync(path, 'x');
    store.rows.set('d1', { id: 'd1', path });
    return { manager: new DownloadManager(store as never, vi.fn()), path };
  };

  test('a document opens with its application', async () => {
    const { manager, path } = withFile('notes.pdf');
    expect(await manager.open('d1')).toBe('opened');
    expect(shell.openPath).toHaveBeenCalledWith(path);
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
  });

  test('a program is shown in its folder and not started', async () => {
    for (const name of ['setup.exe', 'Setup.EXE', 'installer.msi', 'run.bat', 'go.cmd', 'script.ps1', 'a.vbs', 'b.js', 'c.jar', 'd.scr', 'e.lnk', 'f.reg', 'g.hta', 'invoice.pdf.exe', 'trailing.exe. ']) {
      vi.clearAllMocks();
      const { manager, path } = withFile(name.trim().replace(/[. ]+$/, ''));
      expect(await manager.open('d1'), name).toBe('shown');
      expect(shell.showItemInFolder).toHaveBeenCalledWith(path);
      expect(shell.openPath).not.toHaveBeenCalled();
      expect(isExecutableFileName(name), name).toBe(true);
    }
  });

  test('ordinary files are not treated as programs', () => {
    for (const name of ['photo.jpg', 'archive.zip', 'notes.txt', 'exe', 'report.exe.pdf', 'no-extension']) expect(isExecutableFileName(name), name).toBe(false);
  });

  test('a missing file is neither opened nor shown', async () => {
    const store = fakeStore();
    store.rows.set('d1', { id: 'd1', path: join(scratch, 'gone.pdf') });
    expect(await new DownloadManager(store as never, vi.fn()).open('d1')).toBe('missing');
    expect(shell.openPath).not.toHaveBeenCalled();
  });
});
