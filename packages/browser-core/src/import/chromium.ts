import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Db } from '../db.js';
import type { BookmarkTreeNode, ImportedVisit } from './types.js';

/** Milliseconds between 1601-01-01 (the Chromium epoch) and 1970-01-01. */
const EPOCH_OFFSET_MS = 11_644_473_600_000;

/** Converts Chromium time (microseconds since 1601) to Unix milliseconds. */
export function chromiumTimeToUnixMs(value: bigint | number | string): number {
  return Number(BigInt(value) / 1000n) - EPOCH_OFFSET_MS;
}

/** Converts Unix milliseconds to Chromium time (microseconds since 1601). */
export function unixMsToChromiumTime(ms: number): bigint {
  return (BigInt(Math.floor(ms)) + BigInt(EPOCH_OFFSET_MS)) * 1000n;
}

// Core page-transition values (low byte of visits.transition).
const TRANSITIONS: Record<number, ImportedVisit['transition'] | null> = {
  0: 'link',
  1: 'typed',
  2: 'bookmark',
  3: null, // automatic subframe
  4: null, // manual subframe
  5: 'generated',
  6: 'other',
  7: 'form_submit',
  8: 'reload',
  9: 'generated',
  10: 'generated',
};

export interface ImportHistoryOptions {
  /** Only visits at or after this Unix time (ms). */
  since?: number;
  /** Keep at most this many visits, newest first. */
  limit?: number;
}

/**
 * Reads visits from a **copy** of a Chromium `History` database. The file is
 * opened read-only. Subframe loads and hidden URLs are skipped. Visits are
 * returned oldest first.
 */
export function importChromiumHistory(sqliteCopyPath: string, options: ImportHistoryOptions = {}): ImportedVisit[] {
  const db = new Db(sqliteCopyPath, { readOnly: true });
  try {
    const sinceMicros = options.since === undefined ? 0n : unixMsToChromiumTime(options.since);
    const limit = options.limit === undefined ? -1 : Math.max(0, Math.floor(options.limit));
    // Times exceed the safe integer range, so they are converted inside SQL.
    const rows = db.all<{ url: string; title: string | null; at: number; core: number }>(
      `SELECT u.url AS url, u.title AS title,
              (v.visit_time / 1000) - ${EPOCH_OFFSET_MS} AS at,
              (v.transition & 255) AS core
       FROM visits v JOIN urls u ON u.id = v.url
       WHERE u.hidden = 0 AND v.visit_time >= ?
       ORDER BY v.visit_time DESC, v.id DESC
       LIMIT ?`,
      [sinceMicros, limit],
    );
    const visits: ImportedVisit[] = [];
    for (const row of rows) {
      const transition = row.core in TRANSITIONS ? TRANSITIONS[row.core] : 'other';
      if (!transition || !row.url) continue;
      visits.push({ url: row.url, title: row.title ?? '', at: row.at, transition });
    }
    return visits.reverse();
  } finally {
    db.close();
  }
}

interface ChromiumBookmarkNode {
  type?: string;
  name?: string;
  url?: string;
  date_added?: string;
  children?: ChromiumBookmarkNode[];
}

function convertNode(node: ChromiumBookmarkNode): BookmarkTreeNode | null {
  let addedAt: number | undefined;
  if (node.date_added && /^\d+$/.test(node.date_added) && node.date_added !== '0') {
    addedAt = chromiumTimeToUnixMs(node.date_added);
  }
  if (node.type === 'url') {
    if (!node.url) return null;
    const out: BookmarkTreeNode = { kind: 'bookmark', title: node.name ?? '', url: node.url };
    if (addedAt !== undefined) out.addedAt = addedAt;
    return out;
  }
  if (node.type === 'folder' || Array.isArray(node.children)) {
    const out: BookmarkTreeNode = {
      kind: 'folder',
      title: node.name ?? '',
      children: (node.children ?? []).map(convertNode).filter((child): child is BookmarkTreeNode => child !== null),
    };
    if (addedAt !== undefined) out.addedAt = addedAt;
    return out;
  }
  return null;
}

/**
 * Converts the contents of a Chromium `Bookmarks` file. The result starts
 * with the bookmarks bar as a `toolbar` folder, followed by the items of
 * "Other bookmarks" and, when not empty, a folder with the mobile bookmarks.
 */
export function importChromiumBookmarksJson(json: string | object): BookmarkTreeNode[] {
  const data = (typeof json === 'string' ? JSON.parse(json) : json) as {
    roots?: Record<string, ChromiumBookmarkNode | undefined>;
  } | null;
  const roots = data?.roots;
  if (!roots || typeof roots !== 'object') throw new Error('Not a Chromium Bookmarks file');

  const out: BookmarkTreeNode[] = [];
  const bar = roots.bookmark_bar ? convertNode({ ...roots.bookmark_bar, type: 'folder' }) : null;
  out.push({ kind: 'folder', title: 'Bookmarks bar', toolbar: true, children: bar?.children ?? [] });
  const other = roots.other ? convertNode({ ...roots.other, type: 'folder' }) : null;
  out.push(...(other?.children ?? []));
  const mobile = roots.synced ? convertNode({ ...roots.synced, type: 'folder' }) : null;
  if (mobile?.children?.length) {
    out.push({ kind: 'folder', title: mobile.title || 'Mobile bookmarks', children: mobile.children });
  }
  return out;
}

export interface ChromiumProfile {
  browser: 'chrome' | 'edge';
  /** Profile directory name, e.g. `Default` or `Profile 1`. */
  profile: string;
  path: string;
  /** Path of the `History` database, when present. Copy it before reading. */
  historyPath: string | null;
  /** Path of the `Bookmarks` JSON file, when present. */
  bookmarksPath: string | null;
}

const USER_DATA_DIRS: Array<{ browser: ChromiumProfile['browser']; segments: string[] }> = [
  { browser: 'chrome', segments: ['Google', 'Chrome', 'User Data'] },
  { browser: 'edge', segments: ['Microsoft', 'Edge', 'User Data'] },
];

/**
 * Finds Chrome and Edge profiles on Windows. Only checks which files exist;
 * nothing inside the profiles is opened or modified. Returns an empty list
 * when `%LOCALAPPDATA%` is unavailable.
 */
export function locateChromiumProfiles(options: { localAppData?: string } = {}): ChromiumProfile[] {
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if (!localAppData) return [];
  const found: ChromiumProfile[] = [];
  for (const { browser, segments } of USER_DATA_DIRS) {
    const userData = join(localAppData, ...segments);
    let names: string[];
    try {
      names = readdirSync(userData, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    names.sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
    for (const profile of names) {
      const path = join(userData, profile);
      const history = join(path, 'History');
      const bookmarks = join(path, 'Bookmarks');
      const historyPath = existsSync(history) ? history : null;
      const bookmarksPath = existsSync(bookmarks) ? bookmarks : null;
      if (historyPath || bookmarksPath) found.push({ browser, profile, path, historyPath, bookmarksPath });
    }
  }
  return found;
}
