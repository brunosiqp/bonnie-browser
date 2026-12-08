import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FileKeyProvider, Vault } from '@bonnie/vault';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserStore, DEFAULT_SETTINGS, MAX_CLOSED_TABS, SCHEMA_VERSION, localDay } from './index.js';

const DAY = 86_400_000;
// Fixed local noon so day arithmetic is stable in any time zone.
const NOW = new Date(2031, 4, 15, 12, 0, 0).getTime();

let dir: string;
let store: BrowserStore;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bonnie-core-'));
  clock = NOW;
  store = new BrowserStore(':memory:', { now: () => clock });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('BrowserStore', () => {
  it('migrates a new file, enables WAL and reopens without re-running migrations', () => {
    const path = join(dir, 'profile.db');
    const first = new BrowserStore(path);
    expect(first.schemaVersion).toBe(SCHEMA_VERSION);
    first.history.addVisit({ url: 'https://example.test/', title: 'Example' });
    first.bookmarks.add({ title: 'Kept', url: 'https://kept.test/' });
    first.close();

    const raw = new DatabaseSync(path);
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    expect((raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
    raw.close();

    const second = BrowserStore.open(path);
    expect(second.history.count()).toBe(1);
    expect(second.bookmarks.children('other').map((b) => b.title)).toEqual(['Kept']);
    expect(second.searchEngines.list()).toHaveLength(5);
    second.close();
  });

  it('refuses a database created by a newer version', () => {
    const path = join(dir, 'future.db');
    const raw = new DatabaseSync(path);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => new BrowserStore(path)).toThrow(/newer/);
  });

  it('rolls back a failed transaction', () => {
    expect(() =>
      store.transaction(() => {
        store.history.addVisit({ url: 'https://a.test/' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.history.count()).toBe(0);
  });
});

describe('history', () => {
  it('aggregates visits per URL and keeps the latest title', () => {
    store.history.addVisit({ url: 'https://a.test/', title: 'Old', at: NOW - 2 * DAY });
    store.history.addVisit({ url: 'https://a.test/', title: 'New', at: NOW - DAY });
    store.history.addVisit({ url: 'https://a.test/', at: NOW });
    const entry = store.history.get('https://a.test/')!;
    expect(entry).toMatchObject({ title: 'New', visitCount: 3, lastVisitAt: NOW });
    expect(store.history.setTitle('https://a.test/', 'Renamed')).toBe(true);
    expect(store.history.get('https://a.test/')?.title).toBe('Renamed');
  });

  it('searches titles and URLs with every term, treating wildcards literally', () => {
    store.history.addVisit({ url: 'https://docs.example.test/guide', title: 'Getting started' });
    store.history.addVisit({ url: 'https://news.test/today', title: 'Example headlines' });
    store.history.addVisit({ url: 'https://other.test/100%_done', title: 'Unrelated' });
    expect(store.history.search('example', 10).map((e) => e.url).sort()).toEqual([
      'https://docs.example.test/guide',
      'https://news.test/today',
    ]);
    expect(store.history.search('EXAMPLE guide', 10).map((e) => e.url)).toEqual(['https://docs.example.test/guide']);
    expect(store.history.search('%', 10).map((e) => e.url)).toEqual(['https://other.test/100%_done']);
    expect(store.history.search('_', 10)).toHaveLength(1);
    expect(store.history.search('nothing-matches', 10)).toEqual([]);
    expect(store.history.search('', 2)).toHaveLength(2);
  });

  it('orders by frecency: recent and typed visits outrank many old ones', () => {
    for (let i = 0; i < 5; i++) store.history.addVisit({ url: 'https://old.test/', title: 'site', at: NOW - 200 * DAY - i });
    store.history.addVisit({ url: 'https://fresh.test/', title: 'site', at: NOW - DAY });
    store.history.addVisit({ url: 'https://typed.test/', title: 'site', at: NOW - DAY, transition: 'typed' });
    const results = store.history.search('site', 10);
    expect(results.map((e) => e.url)).toEqual(['https://typed.test/', 'https://fresh.test/', 'https://old.test/']);
    expect(results.map((e) => e.frecency)).toEqual([200, 100, 50]);

    // The same history, seen much later, is ranked by volume again.
    clock = NOW + 400 * DAY;
    expect(store.history.search('site', 10)[0]?.url).toBe('https://old.test/');
    expect(store.history.search('site', 1)).toHaveLength(1);
  });

  it('lists recent visits newest first with paging', () => {
    for (let i = 0; i < 5; i++) store.history.addVisit({ url: `https://s.test/${i}`, title: `P${i}`, at: NOW - i * 1000 });
    const page1 = store.history.recent(2);
    expect(page1.map((v) => v.title)).toEqual(['P0', 'P1']);
    const page2 = store.history.recent(2, page1[1]!.at);
    expect(page2.map((v) => v.title)).toEqual(['P2', 'P3']);
    expect(store.history.recent(10, NOW - 4000)).toEqual([]);
  });

  it('returns top sites for web URLs only', () => {
    store.history.addVisit({ url: 'https://a.test/' });
    store.history.addVisit({ url: 'https://b.test/' });
    store.history.addVisit({ url: 'https://b.test/' });
    for (let i = 0; i < 5; i++) store.history.addVisit({ url: 'bonnie://settings' });
    expect(store.history.topSites(5).map((e) => e.url)).toEqual(['https://b.test/', 'https://a.test/']);
    expect(store.history.topSites(1)).toHaveLength(1);
  });

  it('deletes by URL, by range and entirely', () => {
    store.history.addVisit({ url: 'https://a.test/', at: NOW - 3 * DAY });
    store.history.addVisit({ url: 'https://a.test/', at: NOW - DAY });
    store.history.addVisit({ url: 'https://b.test/', at: NOW - DAY });
    store.history.addVisit({ url: 'https://c.test/', at: NOW });

    expect(store.history.deleteRange(NOW - DAY, NOW - DAY)).toBe(2);
    expect(store.history.get('https://b.test/')).toBeNull();
    expect(store.history.get('https://a.test/')).toMatchObject({ visitCount: 1, lastVisitAt: NOW - 3 * DAY });

    expect(store.history.deleteUrl('https://a.test/')).toBe(true);
    expect(store.history.deleteUrl('https://a.test/')).toBe(false);
    expect(store.history.recent(10).map((v) => v.url)).toEqual(['https://c.test/']);

    store.history.clear();
    expect(store.history.count()).toBe(0);
    expect(store.history.recent(10)).toEqual([]);
  });

  it('bulk-inserts imported visits', () => {
    const n = store.history.addVisits([
      { url: 'https://a.test/', title: 'A', at: NOW - 10 },
      { url: 'https://a.test/', title: 'A', at: NOW - 5, transition: 'typed' },
    ]);
    expect(n).toBe(2);
    expect(store.history.get('https://a.test/')?.visitCount).toBe(2);
  });
});

describe('bookmarks', () => {
  it('has the three fixed roots', () => {
    for (const id of ['bar', 'other', 'reading-list']) {
      expect(store.bookmarks.get(id)).toMatchObject({ kind: 'folder', parentId: null });
      expect(() => store.bookmarks.remove(id)).toThrow();
      expect(() => store.bookmarks.move(id, 'other')).toThrow();
    }
  });

  it('adds, orders, renames and searches', () => {
    const a = store.bookmarks.add({ parentId: 'bar', title: 'Alpha', url: 'https://alpha.test/' });
    const b = store.bookmarks.add({ parentId: 'bar', title: 'Beta', url: 'https://beta.test/' });
    const first = store.bookmarks.add({ parentId: 'bar', title: 'First', url: 'https://first.test/', index: 0 });
    expect(store.bookmarks.children('bar').map((n) => [n.title, n.index])).toEqual([
      ['First', 0],
      ['Alpha', 1],
      ['Beta', 2],
    ]);
    expect(first.index).toBe(0);
    expect(store.bookmarks.rename(a.id, 'Alpha renamed').title).toBe('Alpha renamed');
    expect(store.bookmarks.update(b.id, { url: 'https://beta.test/new' }).url).toBe('https://beta.test/new');
    expect(store.bookmarks.search('alpha').map((n) => n.id)).toEqual([a.id]);
    expect(store.bookmarks.search('beta.test/new').map((n) => n.id)).toEqual([b.id]);
    expect(store.bookmarks.search('')).toEqual([]);
    expect(store.bookmarks.isBookmarked('https://alpha.test/')).toBe(true);
    expect(store.bookmarks.isBookmarked('https://nope.test/')).toBe(false);
    expect(() => store.bookmarks.add({ parentId: a.id, title: 'x', url: 'https://x.test/' })).toThrow(/Not a folder/);
    expect(() => store.bookmarks.add({ parentId: 'missing', title: 'x' })).toThrow(/not found/);
  });

  it('moves nodes between folders and within a folder', () => {
    const folder = store.bookmarks.addFolder('Work', 'bar');
    const a = store.bookmarks.add({ parentId: 'bar', title: 'A', url: 'https://a.test/' });
    const b = store.bookmarks.add({ parentId: 'bar', title: 'B', url: 'https://b.test/' });
    const c = store.bookmarks.add({ parentId: 'bar', title: 'C', url: 'https://c.test/' });

    store.bookmarks.move(c.id, 'bar', 0);
    expect(store.bookmarks.children('bar').map((n) => n.title)).toEqual(['C', 'Work', 'A', 'B']);

    expect(store.bookmarks.move(a.id, folder.id)).toMatchObject({ parentId: folder.id, index: 0 });
    store.bookmarks.move(b.id, folder.id, 0);
    expect(store.bookmarks.children(folder.id).map((n) => n.title)).toEqual(['B', 'A']);
    expect(store.bookmarks.children('bar').map((n) => [n.title, n.index])).toEqual([
      ['C', 0],
      ['Work', 1],
    ]);
  });

  it('prevents moving a folder into its own subtree', () => {
    const outer = store.bookmarks.addFolder('Outer');
    const inner = store.bookmarks.addFolder('Inner', outer.id);
    expect(() => store.bookmarks.move(outer.id, inner.id)).toThrow(/itself/);
    expect(() => store.bookmarks.move(outer.id, outer.id)).toThrow(/itself/);
    expect(store.bookmarks.get(outer.id)?.parentId).toBe('other');
  });

  it('removes folders recursively and closes the gap', () => {
    const before = store.bookmarks.add({ title: 'Before', url: 'https://before.test/' });
    const folder = store.bookmarks.addFolder('Folder');
    const after = store.bookmarks.add({ title: 'After', url: 'https://after.test/' });
    const nested = store.bookmarks.addFolder('Nested', folder.id);
    const deep = store.bookmarks.add({ parentId: nested.id, title: 'Deep', url: 'https://deep.test/' });

    expect(store.bookmarks.remove(folder.id)).toBe(true);
    expect(store.bookmarks.remove(folder.id)).toBe(false);
    expect(store.bookmarks.get(nested.id)).toBeNull();
    expect(store.bookmarks.get(deep.id)).toBeNull();
    expect(store.bookmarks.isBookmarked('https://deep.test/')).toBe(false);
    expect(store.bookmarks.children('other').map((n) => [n.id, n.index])).toEqual([
      [before.id, 0],
      [after.id, 1],
    ]);
  });

  it('keeps a reading list with a read flag', () => {
    const one = store.bookmarks.addToReadingList({ url: 'https://read.test/1', title: 'One' });
    const two = store.bookmarks.addToReadingList({ url: 'https://read.test/2', title: 'Two' });
    expect(store.bookmarks.addToReadingList({ url: 'https://read.test/1', title: 'Again' }).id).toBe(one.id);
    expect(store.bookmarks.readingList().map((n) => n.title)).toEqual(['Two', 'One']);
    expect(one.read).toBe(false);

    expect(store.bookmarks.setRead(one.id, true).read).toBe(true);
    expect(store.bookmarks.readingList({ read: false }).map((n) => n.id)).toEqual([two.id]);
    expect(store.bookmarks.readingList({ read: true }).map((n) => n.id)).toEqual([one.id]);
    expect(store.bookmarks.isBookmarked('https://read.test/1')).toBe(false);

    const regular = store.bookmarks.add({ title: 'Regular', url: 'https://regular.test/' });
    expect(() => store.bookmarks.setRead(regular.id, true)).toThrow();
  });

  it('imports and exports a portable tree', () => {
    const count = store.bookmarks.importTree([
      { kind: 'folder', title: 'Bar', toolbar: true, children: [{ kind: 'bookmark', title: 'On bar', url: 'https://bar.test/' }] },
      { kind: 'folder', title: 'Folder', children: [{ kind: 'bookmark', title: 'Inside', url: 'https://in.test/', addedAt: 1_700_000_000_000 }] },
      { kind: 'bookmark', title: 'Loose', url: 'https://loose.test/' },
    ]);
    expect(count).toBe(3);
    expect(store.bookmarks.children('bar').map((n) => n.title)).toEqual(['On bar']);
    expect(store.bookmarks.children('other').map((n) => n.title)).toEqual(['Folder', 'Loose']);
    const tree = store.bookmarks.exportTree();
    expect(tree[0]).toMatchObject({ toolbar: true, children: [{ title: 'On bar', url: 'https://bar.test/' }] });
    expect(tree[1]).toMatchObject({ kind: 'folder', title: 'Folder', children: [{ title: 'Inside', addedAt: 1_700_000_000_000 }] });
    expect(tree[2]).toMatchObject({ kind: 'bookmark', title: 'Loose' });
  });
});

describe('downloads', () => {
  it('creates, merges updates, lists newest first and removes', () => {
    store.downloads.upsert({ id: 'd1', url: 'https://files.test/a.zip', filename: 'a.zip', path: 'C:\\tmp\\a.zip', mime: 'application/zip', totalBytes: 100, startedAt: NOW - 10 });
    store.downloads.upsert({ id: 'd2', url: 'https://files.test/b.pdf', filename: 'b.pdf', startedAt: NOW });
    expect(store.downloads.get('d1')).toEqual({
      id: 'd1',
      url: 'https://files.test/a.zip',
      filename: 'a.zip',
      path: 'C:\\tmp\\a.zip',
      mime: 'application/zip',
      totalBytes: 100,
      receivedBytes: 0,
      state: 'in-progress',
      startedAt: NOW - 10,
      endedAt: null,
    });

    store.downloads.upsert({ id: 'd1', receivedBytes: 40 });
    expect(store.downloads.get('d1')).toMatchObject({ receivedBytes: 40, filename: 'a.zip', state: 'in-progress' });

    clock = NOW + 500;
    const done = store.downloads.upsert({ id: 'd1', receivedBytes: 100, state: 'completed' });
    expect(done).toMatchObject({ state: 'completed', endedAt: NOW + 500, startedAt: NOW - 10 });
    expect(done).toEqual(store.downloads.get('d1'));

    expect(store.downloads.list().map((d) => d.id)).toEqual(['d2', 'd1']);
    expect(store.downloads.list({ state: 'completed' }).map((d) => d.id)).toEqual(['d1']);
    expect(store.downloads.list({ limit: 1 })).toHaveLength(1);

    expect(store.downloads.clear({ onlyFinished: true })).toBe(1);
    expect(store.downloads.list().map((d) => d.id)).toEqual(['d2']);
    expect(store.downloads.remove('d2')).toBe(true);
    expect(store.downloads.remove('d2')).toBe(false);
    store.downloads.upsert({ id: 'd3' });
    expect(store.downloads.clear()).toBe(1);
  });
});

describe('passwords', () => {
  const PASSWORD = 'synthetic-P@ssw0rd-canary-91c4';

  async function openWithVault(): Promise<{ db: BrowserStore; vault: Vault; path: string }> {
    const vault = new Vault(join(dir, 'vault.json'), new FileKeyProvider(join(dir, 'vault.key')));
    await vault.open();
    const path = join(dir, 'passwords.db');
    return { db: new BrowserStore(path, { vault }), vault, path };
  }

  it('saves, finds by origin, reveals and removes', async () => {
    const { db, vault } = await openWithVault();
    const entry = await db.passwords.save({ origin: 'https://shop.test/login?next=/', username: 'alice', password: PASSWORD });
    await db.passwords.save({ origin: 'https://shop.test', username: 'bob', password: 'synthetic-second' });
    await db.passwords.save({ origin: 'https://other.test', username: 'alice', password: 'synthetic-third' });

    expect(entry).toMatchObject({ origin: 'https://shop.test', username: 'alice' });
    expect(db.passwords.findForOrigin('https://shop.test/account').map((e) => e.username).sort()).toEqual(['alice', 'bob']);
    expect(db.passwords.findForOrigin('http://shop.test')).toEqual([]);
    expect(db.passwords.list()).toHaveLength(3);
    expect(JSON.stringify(db.passwords.list())).not.toContain(PASSWORD);
    expect(await db.passwords.reveal(entry.id)).toBe(PASSWORD);
    expect(await db.passwords.reveal('missing')).toBeNull();

    const updated = await db.passwords.save({ origin: 'https://shop.test', username: 'alice', password: 'synthetic-changed' });
    expect(updated.id).toBe(entry.id);
    expect(db.passwords.list()).toHaveLength(3);
    expect(await db.passwords.reveal(entry.id)).toBe('synthetic-changed');

    expect(await db.passwords.remove(entry.id)).toBe(true);
    expect(await db.passwords.remove(entry.id)).toBe(false);
    expect(vault.has(entry.passwordRef)).toBe(false);
    expect(await db.passwords.clear()).toBe(2);
    expect(vault.list()).toEqual([]);
    db.close();
  });

  it('never writes the password in clear text to the SQLite files or the vault file', async () => {
    const { db, path } = await openWithVault();
    const entry = await db.passwords.save({ origin: 'https://shop.test', username: 'alice', password: PASSWORD });

    const needles = [Buffer.from(PASSWORD, 'utf8'), Buffer.from(PASSWORD, 'utf16le'), Buffer.from(Buffer.from(PASSWORD).toString('base64'))];
    const scan = (): string[] => {
      const leaks: string[] = [];
      for (const name of readdirSync(dir)) {
        const bytes = readFileSync(join(dir, name));
        if (needles.some((needle) => bytes.includes(needle))) leaks.push(name);
      }
      return leaks;
    };

    // While open: main file plus write-ahead log.
    expect(readdirSync(dir).some((name) => name.startsWith('passwords.db'))).toBe(true);
    expect(scan()).toEqual([]);
    db.close();
    // After the checkpoint everything lives in the main file.
    expect(scan()).toEqual([]);
    const main = readFileSync(path);
    expect(main.includes(Buffer.from('alice'))).toBe(true);
    expect(main.includes(Buffer.from(entry.passwordRef))).toBe(true);

    const raw = new DatabaseSync(path);
    const columns = (raw.prepare('PRAGMA table_info(passwords)').all() as Array<{ name: string }>).map((c) => c.name);
    raw.close();
    expect(columns).toEqual(['id', 'origin', 'username', 'password_ref', 'created_at', 'updated_at']);
  });

  it('requires a vault', async () => {
    await expect(store.passwords.save({ origin: 'https://a.test', username: 'u', password: 'synthetic' })).rejects.toThrow(/vault/);
    expect(store.passwords.list()).toEqual([]);
  });
});

describe('siteSettings', () => {
  it('stores permissions per origin with defaults', () => {
    const s = store.siteSettings;
    expect(s.getPermission('https://cam.test', 'camera')).toBe('ask');
    expect(s.getPermission('https://cam.test', 'popups')).toBe('block');
    expect(s.getPermission('https://cam.test', 'something-new')).toBe('ask');

    s.setPermission('https://cam.test/room/1', 'camera', 'allow');
    s.setPermission('https://cam.test', 'notifications', 'block');
    s.setPermission('https://other.test', 'camera', 'block');
    expect(s.getPermission('https://cam.test', 'camera')).toBe('allow');
    expect(s.getPermission('http://cam.test', 'camera')).toBe('ask');
    expect(s.permissionsForOrigin('https://cam.test')).toEqual({ camera: 'allow', notifications: 'block' });
    expect(s.listPermissions('camera').map((p) => [p.origin, p.value])).toEqual([
      ['https://cam.test', 'allow'],
      ['https://other.test', 'block'],
    ]);
    expect(s.listPermissions()).toHaveLength(3);

    s.setPermission('https://cam.test', 'camera', 'ask');
    expect(s.getPermission('https://cam.test', 'camera')).toBe('ask');
    expect(s.resetPermission('https://cam.test', 'notifications')).toBe(true);
    expect(s.resetPermission('https://cam.test', 'notifications')).toBe(false);
    expect(() => s.setPermission('https://cam.test', 'camera', 'maybe' as never)).toThrow();
  });

  it('stores zoom per origin', () => {
    const s = store.siteSettings;
    expect(s.getZoom('https://zoom.test')).toBe(1);
    expect(s.setZoom('https://zoom.test/page', 1.25)).toBe(1.25);
    expect(s.getZoom('https://zoom.test')).toBe(1.25);
    expect(s.setZoom('https://big.test', 99)).toBe(5);
    expect(s.setZoom('https://small.test', 0)).toBe(0.25);
    expect(s.zoomLevels()).toHaveLength(3);
    s.setZoom('https://zoom.test', 1);
    expect(s.zoomLevels().map((z) => z.origin)).toEqual(['https://big.test', 'https://small.test']);

    s.setPermission('https://big.test', 'camera', 'allow');
    s.clearOrigin('https://big.test');
    expect(s.getZoom('https://big.test')).toBe(1);
    expect(s.permissionsForOrigin('https://big.test')).toEqual({});
  });
});

describe('settings', () => {
  it('returns defaults and persists typed values', () => {
    expect(store.settings.all()).toEqual(DEFAULT_SETTINGS);
    expect(store.settings.get('searchEngine')).toBe('duckduckgo');
    expect(store.settings.isSet('theme')).toBe(false);

    store.settings.set('theme', 'dark');
    store.settings.set('homeSections', ['search', 'bookmarks']);
    store.settings.update({ accentColor: '#ff0066', barLayout: 'side', homepage: 'https://start.test/' });
    expect(store.settings.all()).toMatchObject({
      theme: 'dark',
      homeSections: ['search', 'bookmarks'],
      accentColor: '#ff0066',
      barLayout: 'side',
      homepage: 'https://start.test/',
    });
    expect(store.settings.isSet('theme')).toBe(true);

    store.settings.reset('theme');
    expect(store.settings.get('theme')).toBe('system');
    store.settings.reset();
    expect(store.settings.all()).toEqual(DEFAULT_SETTINGS);
  });

  it('does not let callers mutate the defaults and rejects unknown keys', () => {
    store.settings.get('homeSections').push('recent-tabs');
    expect(store.settings.get('homeSections')).toEqual(DEFAULT_SETTINGS.homeSections);
    expect(() => store.settings.set('nope' as never, 1 as never)).toThrow(/Unknown setting/);
  });
});

describe('sessionState', () => {
  it('saves and restores windows and tabs', () => {
    expect(store.sessionState.load()).toBeNull();
    const snapshot = {
      activeWindowIndex: 0,
      windows: [
        {
          id: 'w1',
          bounds: { x: 10, y: 20, width: 1280, height: 800 },
          state: 'maximized' as const,
          activeTabIndex: 1,
          tabs: [
            { url: 'https://a.test/', title: 'A', pinned: true },
            { url: 'https://b.test/2', title: 'B', history: [{ url: 'https://b.test/1', title: 'B1' }, { url: 'https://b.test/2', title: 'B' }], historyIndex: 1 },
          ],
        },
      ],
    };
    store.sessionState.save(snapshot);
    expect(store.sessionState.load()).toEqual({ ...snapshot, savedAt: NOW });

    clock = NOW + 1000;
    store.sessionState.save({ windows: [] });
    expect(store.sessionState.load()).toEqual({ windows: [], savedAt: NOW + 1000 });
    store.sessionState.clear();
    expect(store.sessionState.load()).toBeNull();
  });

  it('keeps at most 25 recently closed tabs, newest first', () => {
    for (let i = 0; i < MAX_CLOSED_TABS + 5; i++) {
      clock = NOW + i;
      store.sessionState.pushClosedTab({ url: `https://t.test/${i}`, title: `T${i}` }, { windowId: 'w1', index: i });
    }
    const closed = store.sessionState.recentlyClosed();
    expect(MAX_CLOSED_TABS).toBe(25);
    expect(closed).toHaveLength(25);
    expect(closed[0]).toMatchObject({ tab: { title: 'T29' }, windowId: 'w1', index: 29, closedAt: NOW + 29 });
    expect(closed[24]?.tab.title).toBe('T5');
    expect(store.sessionState.recentlyClosed(3).map((c) => c.tab.title)).toEqual(['T29', 'T28', 'T27']);

    expect(store.sessionState.popClosedTab()?.tab.title).toBe('T29');
    const target = closed[10]!;
    expect(store.sessionState.popClosedTab(target.id)?.tab.title).toBe(target.tab.title);
    expect(store.sessionState.popClosedTab(target.id)).toBeNull();
    expect(store.sessionState.recentlyClosed()).toHaveLength(23);
    store.sessionState.clearClosedTabs();
    expect(store.sessionState.popClosedTab()).toBeNull();
  });
});

describe('privacyStats', () => {
  it('counts per day, kind and domain', () => {
    const p = store.privacyStats;
    p.record('Tracker.test', 'tracker');
    p.record('tracker.test', 'tracker', 2);
    p.record('ads.test', 'ad');
    p.record('ads.test', 'ad', 4, NOW - DAY);
    p.record('tracker.test', 'tracker', 1, NOW - 6 * DAY);
    p.record('ancient.test', 'tracker', 50, NOW - 7 * DAY);
    p.record('', 'tracker');
    p.record('zero.test', 'ad', 0);

    const week = p.summary(7);
    expect(week.from).toBe(localDay(NOW - 6 * DAY));
    expect(week.to).toBe(localDay(NOW));
    expect(week.total).toBe(9);
    expect(week.byKind).toEqual({ tracker: 4, ad: 5 });
    expect(week.days).toHaveLength(7);
    expect(week.days[6]).toEqual({ day: localDay(NOW), total: 4, byKind: { tracker: 3, ad: 1 } });
    expect(week.days[5]).toEqual({ day: localDay(NOW - DAY), total: 4, byKind: { ad: 4 } });
    expect(week.days[1]).toEqual({ day: localDay(NOW - 5 * DAY), total: 0, byKind: {} });
    expect(week.domains).toEqual([
      { domain: 'ads.test', total: 5, byKind: { ad: 5 } },
      { domain: 'tracker.test', total: 4, byKind: { tracker: 4 } },
    ]);

    expect(p.summary(1).total).toBe(4);
    expect(p.summary(30).total).toBe(59);
    expect(p.prune(7)).toBe(1);
    expect(p.summary(30).total).toBe(9);
    p.clear();
    expect(p.summary(7).total).toBe(0);
  });
});
