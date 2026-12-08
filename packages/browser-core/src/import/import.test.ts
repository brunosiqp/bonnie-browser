import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BrowserStore,
  chromiumTimeToUnixMs,
  exportBookmarksHtml,
  importChromiumBookmarksJson,
  importChromiumHistory,
  locateChromiumProfiles,
  parseBookmarksHtml,
  parseCsv,
  parsePasswordsCsv,
  unixMsToChromiumTime,
  type BookmarkTreeNode,
} from '../index.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bonnie-import-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Netscape bookmark files', () => {
  const tree: BookmarkTreeNode[] = [
    {
      kind: 'folder',
      title: 'Bookmarks bar',
      toolbar: true,
      addedAt: 1_700_000_000_000,
      children: [
        { kind: 'bookmark', title: 'Example & <Friends> "quoted"', url: 'https://example.test/?a=1&b=2', addedAt: 1_700_000_001_000 },
        {
          kind: 'folder',
          title: 'Nested',
          children: [
            { kind: 'bookmark', title: 'Deep', url: 'https://deep.test/it\'s' },
            { kind: 'folder', title: 'Empty', children: [] },
          ],
        },
      ],
    },
    { kind: 'folder', title: 'Reading', children: [{ kind: 'bookmark', title: 'Ünïcödé ✓', url: 'https://unicode.test/' }] },
    { kind: 'bookmark', title: 'Loose', url: 'https://loose.test/' },
  ];

  it('round-trips through export and parse', () => {
    const html = exportBookmarksHtml(tree);
    expect(html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>')).toBe(true);
    expect(html).toContain('PERSONAL_TOOLBAR_FOLDER="true"');
    expect(html).toContain('HREF="https://example.test/?a=1&amp;b=2"');
    expect(parseBookmarksHtml(html)).toEqual(tree);
    expect(exportBookmarksHtml(parseBookmarksHtml(html))).toBe(html);
  });

  it('parses a file as written by other browsers', () => {
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1600000000" LAST_MODIFIED="1600000500" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
        <DT><A HREF="https://one.test/" ADD_DATE="1600000001" ICON="data:image/png;base64,AAAA">One &amp; only</A>
        <DT><h3>lower case</h3>
        <dl><p>
            <dt><a href='https://two.test/'>Two <b>bold</b></a>
        </dl><p>
    </DL><p>
    <DT><A HREF="https://three.test/">Three &#233;&#x1F600;</A>
    <DD>A description line that is ignored
    <DT><A>no href</A>
</DL><p>`;
    expect(parseBookmarksHtml(html)).toEqual([
      {
        kind: 'folder',
        title: 'Bookmarks bar',
        toolbar: true,
        addedAt: 1_600_000_000_000,
        children: [
          { kind: 'bookmark', title: 'One & only', url: 'https://one.test/', addedAt: 1_600_000_001_000 },
          { kind: 'folder', title: 'lower case', children: [{ kind: 'bookmark', title: 'Two bold', url: 'https://two.test/' }] },
        ],
      },
      { kind: 'bookmark', title: 'Three é\u{1F600}', url: 'https://three.test/' },
    ]);
    expect(parseBookmarksHtml('')).toEqual([]);
  });

  it('round-trips through the store', () => {
    const store = new BrowserStore(':memory:');
    store.bookmarks.importTree(parseBookmarksHtml(exportBookmarksHtml(tree)));
    const again = parseBookmarksHtml(exportBookmarksHtml(store.bookmarks.exportTree()));
    const strip = (nodes: BookmarkTreeNode[]): unknown =>
      nodes.map((n) => ({ kind: n.kind, title: n.title, url: n.url, toolbar: n.toolbar, children: n.children && strip(n.children) }));
    expect(strip(again)).toEqual(strip(tree));
    store.close();
  });
});

describe('parsePasswordsCsv', () => {
  it('parses quoted fields, escaped quotes, commas and line breaks', () => {
    const csv = [
      'name,url,username,password,note',
      'shop.test,https://shop.test/login,alice,synthetic-plain,',
      '"Bank, Inc.",https://bank.test/,"bob, jr","syn""thetic,pass","line one',
      'line two"',
      'empty-password,https://skip.test/,carol,,',
      'trailing,https://trail.test/,dave,synthetic-last',
    ].join('\r\n');
    expect(parsePasswordsCsv(`﻿${csv}\r\n`)).toEqual([
      { name: 'shop.test', url: 'https://shop.test/login', username: 'alice', password: 'synthetic-plain', note: '' },
      { name: 'Bank, Inc.', url: 'https://bank.test/', username: 'bob, jr', password: 'syn"thetic,pass', note: 'line one\r\nline two' },
      { name: 'trailing', url: 'https://trail.test/', username: 'dave', password: 'synthetic-last', note: '' },
    ]);
  });

  it('locates columns by header and rejects unrelated files', () => {
    expect(parsePasswordsCsv('URL,Password,Username\nhttps://a.test/, synthetic spaced ,u\n')).toEqual([
      { name: '', url: 'https://a.test/', username: 'u', password: ' synthetic spaced ', note: '' },
    ]);
    expect(parsePasswordsCsv('')).toEqual([]);
    expect(() => parsePasswordsCsv('a,b,c\n1,2,3')).toThrow();
  });

  it('exposes the underlying CSV parser', () => {
    expect(parseCsv('a,,"c"\n\n"",x\n')).toEqual([
      ['a', '', 'c'],
      ['', 'x'],
    ]);
  });
});

describe('Chromium importers', () => {
  const T0 = Date.UTC(2030, 0, 15, 10, 0, 0);

  function createHistoryDb(path: string): void {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE urls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url LONGVARCHAR,
        title LONGVARCHAR,
        visit_count INTEGER DEFAULT 0 NOT NULL,
        typed_count INTEGER DEFAULT 0 NOT NULL,
        last_visit_time INTEGER NOT NULL,
        hidden INTEGER DEFAULT 0 NOT NULL
      );
      CREATE TABLE visits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url INTEGER NOT NULL,
        visit_time INTEGER NOT NULL,
        from_visit INTEGER,
        transition INTEGER DEFAULT 0 NOT NULL,
        segment_id INTEGER,
        visit_duration INTEGER DEFAULT 0 NOT NULL
      );
    `);
    const url = db.prepare('INSERT INTO urls (id, url, title, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?)');
    url.run(1, 'https://one.test/', 'One', unixMsToChromiumTime(T0 + 2000), 0);
    url.run(2, 'https://two.test/page', null, unixMsToChromiumTime(T0 + 1000), 0);
    url.run(3, 'https://hidden.test/', 'Hidden', unixMsToChromiumTime(T0), 1);
    const visit = db.prepare('INSERT INTO visits (url, visit_time, transition) VALUES (?, ?, ?)');
    // Qualifier bits sit above the low byte and must be ignored.
    visit.run(1, unixMsToChromiumTime(T0), 0x30000000 | 1);
    visit.run(2, unixMsToChromiumTime(T0 + 1000), 0x10000000 | 0);
    visit.run(1, unixMsToChromiumTime(T0 + 2000), 0x10000000 | 8);
    visit.run(1, unixMsToChromiumTime(T0 + 2500), 3);
    visit.run(3, unixMsToChromiumTime(T0 + 3000), 0);
    visit.run(2, unixMsToChromiumTime(T0 + 4000), 7);
    db.close();
  }

  it('converts between Chromium and Unix time', () => {
    expect(chromiumTimeToUnixMs(11_644_473_600_000_000n)).toBe(0);
    expect(chromiumTimeToUnixMs('13350000000000000')).toBe(1_705_526_400_000);
    expect(chromiumTimeToUnixMs(unixMsToChromiumTime(T0))).toBe(T0);
    expect(unixMsToChromiumTime(T0) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it('reads visits from a copy of a History database without modifying it', () => {
    const path = join(dir, 'History-copy');
    createHistoryDb(path);
    const before = readFileSync(path);
    const mtime = statSync(path).mtimeMs;

    expect(importChromiumHistory(path)).toEqual([
      { url: 'https://one.test/', title: 'One', at: T0, transition: 'typed' },
      { url: 'https://two.test/page', title: '', at: T0 + 1000, transition: 'link' },
      { url: 'https://one.test/', title: 'One', at: T0 + 2000, transition: 'reload' },
      { url: 'https://two.test/page', title: '', at: T0 + 4000, transition: 'form_submit' },
    ]);
    expect(importChromiumHistory(path, { since: T0 + 1500 }).map((v) => v.at)).toEqual([T0 + 2000, T0 + 4000]);
    expect(importChromiumHistory(path, { limit: 1 }).map((v) => v.at)).toEqual([T0 + 4000]);

    expect(readFileSync(path).equals(before)).toBe(true);
    expect(statSync(path).mtimeMs).toBe(mtime);
    expect(readdirSync(dir)).toEqual(['History-copy']);
  });

  it('feeds imported visits into the store', () => {
    const path = join(dir, 'History-copy');
    createHistoryDb(path);
    const store = new BrowserStore(':memory:', { now: () => T0 + 10_000 });
    expect(store.history.addVisits(importChromiumHistory(path))).toBe(4);
    expect(store.history.get('https://one.test/')).toMatchObject({ title: 'One', visitCount: 2, lastVisitAt: T0 + 2000 });
    expect(store.history.recent(1)[0]).toMatchObject({ url: 'https://two.test/page', at: T0 + 4000 });
    store.close();
  });

  it('fails clearly for a missing file or a foreign database', () => {
    expect(() => importChromiumHistory(join(dir, 'missing'))).toThrow();
    const other = join(dir, 'other.db');
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE t (x)');
    db.close();
    expect(() => importChromiumHistory(other)).toThrow();
  });

  it('converts a Bookmarks JSON file', () => {
    const added = unixMsToChromiumTime(T0).toString();
    const json = JSON.stringify({
      checksum: 'synthetic',
      version: 1,
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: 'Bookmarks bar',
          date_added: added,
          children: [
            { type: 'url', name: 'One', url: 'https://one.test/', date_added: added, guid: 'g1', id: '5' },
            {
              type: 'folder',
              name: 'Folder',
              date_added: '0',
              children: [{ type: 'url', name: 'Two', url: 'https://two.test/' }, { type: 'url', name: 'No URL' }],
            },
          ],
        },
        other: { type: 'folder', name: 'Other bookmarks', children: [{ type: 'url', name: 'Three', url: 'https://three.test/' }] },
        synced: { type: 'folder', name: 'Mobile bookmarks', children: [] },
      },
    });
    const expected: BookmarkTreeNode[] = [
      {
        kind: 'folder',
        title: 'Bookmarks bar',
        toolbar: true,
        children: [
          { kind: 'bookmark', title: 'One', url: 'https://one.test/', addedAt: T0 },
          { kind: 'folder', title: 'Folder', children: [{ kind: 'bookmark', title: 'Two', url: 'https://two.test/' }] },
        ],
      },
      { kind: 'bookmark', title: 'Three', url: 'https://three.test/' },
    ];
    expect(importChromiumBookmarksJson(json)).toEqual(expected);
    expect(importChromiumBookmarksJson(JSON.parse(json))).toEqual(expected);
    expect(() => importChromiumBookmarksJson('{}')).toThrow();
    expect(() => importChromiumBookmarksJson('not json')).toThrow();

    const store = new BrowserStore(':memory:');
    expect(store.bookmarks.importTree(importChromiumBookmarksJson(json))).toBe(3);
    expect(store.bookmarks.children('bar').map((n) => n.title)).toEqual(['One', 'Folder']);
    expect(store.bookmarks.children('other').map((n) => n.title)).toEqual(['Three']);
    store.close();
  });

  it('locates Chrome and Edge profiles without touching them', () => {
    const chrome = join(dir, 'Google', 'Chrome', 'User Data');
    const edge = join(dir, 'Microsoft', 'Edge', 'User Data');
    for (const p of [join(chrome, 'Default'), join(chrome, 'Profile 2'), join(chrome, 'Profile 10'), join(chrome, 'Crashpad'), join(chrome, 'Profile 3'), join(edge, 'Default')]) {
      mkdirSync(p, { recursive: true });
    }
    writeFileSync(join(chrome, 'Default', 'History'), 'synthetic');
    writeFileSync(join(chrome, 'Default', 'Bookmarks'), '{}');
    writeFileSync(join(chrome, 'Default', 'Login Data'), 'synthetic');
    writeFileSync(join(chrome, 'Profile 2', 'Bookmarks'), '{}');
    writeFileSync(join(chrome, 'Profile 10', 'History'), 'synthetic');
    writeFileSync(join(chrome, 'Crashpad', 'History'), 'synthetic');
    writeFileSync(join(edge, 'Default', 'History'), 'synthetic');

    const found = locateChromiumProfiles({ localAppData: dir });
    expect(found).toEqual([
      { browser: 'chrome', profile: 'Default', path: join(chrome, 'Default'), historyPath: join(chrome, 'Default', 'History'), bookmarksPath: join(chrome, 'Default', 'Bookmarks') },
      { browser: 'chrome', profile: 'Profile 2', path: join(chrome, 'Profile 2'), historyPath: null, bookmarksPath: join(chrome, 'Profile 2', 'Bookmarks') },
      { browser: 'chrome', profile: 'Profile 10', path: join(chrome, 'Profile 10'), historyPath: join(chrome, 'Profile 10', 'History'), bookmarksPath: null },
      { browser: 'edge', profile: 'Default', path: join(edge, 'Default'), historyPath: join(edge, 'Default', 'History'), bookmarksPath: null },
    ]);
    expect(JSON.stringify(found)).not.toContain('Login Data');
    expect(readdirSync(join(chrome, 'Default')).sort()).toEqual(['Bookmarks', 'History', 'Login Data']);
    expect(locateChromiumProfiles({ localAppData: join(dir, 'nowhere') })).toEqual([]);
  });
});
