import { randomUUID } from 'node:crypto';
import { likeContains, type Clock, type Db } from './db.js';
import type { BookmarkTreeNode } from './import/types.js';

export const BOOKMARK_ROOTS = ['bar', 'other', 'reading-list'] as const;
export type BookmarkRootId = (typeof BOOKMARK_ROOTS)[number];

export interface BookmarkNode {
  id: string;
  /** Null only for the fixed roots. */
  parentId: string | null;
  kind: 'folder' | 'bookmark';
  title: string;
  url: string | null;
  /** Zero-based position among siblings. */
  index: number;
  /** Reading-list flag; always false elsewhere. */
  read: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AddBookmarkInput {
  /** Defaults to `other`. */
  parentId?: string;
  title: string;
  /** Omit to create a folder. */
  url?: string;
  /** Position among siblings; appended when omitted. */
  index?: number;
  createdAt?: number;
}

interface Row {
  id: string;
  parent_id: string | null;
  kind: 'folder' | 'bookmark';
  title: string;
  url: string | null;
  position: number;
  is_read: number;
  created_at: number;
  updated_at: number;
}

function toNode(row: Row): BookmarkNode {
  return {
    id: row.id,
    parentId: row.parent_id,
    kind: row.kind,
    title: row.title,
    url: row.url,
    index: row.position,
    read: row.is_read === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isRoot(id: string): boolean {
  return (BOOKMARK_ROOTS as readonly string[]).includes(id);
}

export class BookmarksRepository {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  get(id: string): BookmarkNode | null {
    const row = this.db.get<Row>('SELECT * FROM bookmarks WHERE id = ?', [id]);
    return row ? toNode(row) : null;
  }

  /** Adds a bookmark, or a folder when `url` is omitted. */
  add(input: AddBookmarkInput): BookmarkNode {
    return this.db.transaction(() => {
      const parentId = input.parentId ?? 'other';
      this.requireFolder(parentId);
      const id = randomUUID();
      const at = input.createdAt ?? this.now();
      const index = this.openSlot(parentId, input.index);
      this.db.run(
        `INSERT INTO bookmarks (id, parent_id, kind, title, url, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, parentId, input.url === undefined ? 'folder' : 'bookmark', input.title, input.url ?? null, index, at, at],
      );
      return this.get(id)!;
    });
  }

  addFolder(title: string, parentId: string = 'other', index?: number): BookmarkNode {
    return this.add({ title, parentId, index });
  }

  /** Moves a node to another folder and/or position. Roots cannot be moved. */
  move(id: string, parentId: string, index?: number): BookmarkNode {
    return this.db.transaction(() => {
      const node = this.requireNode(id);
      if (isRoot(id)) throw new Error('Root folders cannot be moved');
      this.requireFolder(parentId);
      for (let cursor: string | null = parentId; cursor; cursor = this.get(cursor)?.parentId ?? null) {
        if (cursor === id) throw new Error('A folder cannot be moved into itself');
      }
      this.db.run('UPDATE bookmarks SET parent_id = NULL, position = -1 WHERE id = ?', [id]);
      this.closeGap(node.parentId!, node.index);
      const target = this.openSlot(parentId, index);
      this.db.run('UPDATE bookmarks SET parent_id = ?, position = ?, updated_at = ? WHERE id = ?', [
        parentId,
        target,
        this.now(),
        id,
      ]);
      return this.get(id)!;
    });
  }

  rename(id: string, title: string): BookmarkNode {
    return this.update(id, { title });
  }

  /** Changes the title and/or URL of a node. */
  update(id: string, changes: { title?: string; url?: string }): BookmarkNode {
    const node = this.requireNode(id);
    if (changes.url !== undefined && node.kind !== 'bookmark') throw new Error('Folders have no URL');
    this.db.run('UPDATE bookmarks SET title = ?, url = ?, updated_at = ? WHERE id = ?', [
      changes.title ?? node.title,
      changes.url ?? node.url,
      this.now(),
      id,
    ]);
    return this.get(id)!;
  }

  /** Removes a node and, for folders, everything inside. Roots cannot be removed. */
  remove(id: string): boolean {
    return this.db.transaction(() => {
      const node = this.get(id);
      if (!node) return false;
      if (isRoot(id)) throw new Error('Root folders cannot be removed');
      this.db.run('DELETE FROM bookmarks WHERE id = ?', [id]);
      this.closeGap(node.parentId!, node.index);
      return true;
    });
  }

  /** Removes every bookmark pointing at `url`. Returns how many were removed. */
  removeByUrl(url: string): number {
    return this.db.transaction(() => {
      const ids = this.db.all<{ id: string }>('SELECT id FROM bookmarks WHERE url = ?', [url]);
      for (const { id } of ids) this.remove(id);
      return ids.length;
    });
  }

  children(folderId: string): BookmarkNode[] {
    return this.db
      .all<Row>('SELECT * FROM bookmarks WHERE parent_id = ? ORDER BY position', [folderId])
      .map(toNode);
  }

  /** Bookmarks (not folders) whose title or URL contains every term. */
  search(query: string, limit = 50): BookmarkNode[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const params: Record<string, string | number> = { limit: Math.max(0, Math.floor(limit)) };
    const conditions = terms.map((term, i) => {
      params[`t${i}`] = likeContains(term);
      return `(title LIKE :t${i} ESCAPE '\\' OR url LIKE :t${i} ESCAPE '\\')`;
    });
    return this.db
      .all<Row>(
        `SELECT * FROM bookmarks WHERE kind = 'bookmark' AND ${conditions.join(' AND ')}
         ORDER BY updated_at DESC, title LIMIT :limit`,
        params,
      )
      .map(toNode);
  }

  /** True when the URL is saved anywhere outside the reading list. */
  isBookmarked(url: string): boolean {
    return (
      this.db.get("SELECT 1 AS x FROM bookmarks WHERE url = ? AND parent_id IS NOT 'reading-list' LIMIT 1", [url]) !==
      undefined
    );
  }

  findByUrl(url: string): BookmarkNode[] {
    return this.db.all<Row>('SELECT * FROM bookmarks WHERE url = ? ORDER BY created_at', [url]).map(toNode);
  }

  // Reading list -----------------------------------------------------------

  /** Adds a page to the reading list, or returns the existing entry for that URL. */
  addToReadingList(item: { url: string; title: string }): BookmarkNode {
    const existing = this.db.get<Row>("SELECT * FROM bookmarks WHERE parent_id = 'reading-list' AND url = ?", [
      item.url,
    ]);
    if (existing) return toNode(existing);
    return this.add({ parentId: 'reading-list', title: item.title, url: item.url, index: 0 });
  }

  readingList(filter: { read?: boolean } = {}): BookmarkNode[] {
    const items = this.children('reading-list');
    return filter.read === undefined ? items : items.filter((item) => item.read === filter.read);
  }

  setRead(id: string, read: boolean): BookmarkNode {
    const node = this.requireNode(id);
    if (node.parentId !== 'reading-list') throw new Error('Only reading-list entries can be marked as read');
    this.db.run('UPDATE bookmarks SET is_read = ?, updated_at = ? WHERE id = ?', [read ? 1 : 0, this.now(), id]);
    return this.get(id)!;
  }

  // Import / export --------------------------------------------------------

  /**
   * Inserts a portable tree. Children of a folder flagged `toolbar` go to the
   * bookmarks bar; everything else goes under `parentId`. Returns the number
   * of bookmarks (not folders) created.
   */
  importTree(nodes: BookmarkTreeNode[], parentId: string = 'other'): number {
    const insert = (list: BookmarkTreeNode[], parent: string): number => {
      let count = 0;
      for (const node of list) {
        if (node.kind === 'bookmark') {
          if (!node.url) continue;
          this.add({ parentId: parent, title: node.title, url: node.url, createdAt: node.addedAt });
          count++;
        } else if (node.toolbar) {
          count += insert(node.children ?? [], 'bar');
        } else {
          const folder = this.add({ parentId: parent, title: node.title, createdAt: node.addedAt });
          count += insert(node.children ?? [], folder.id);
        }
      }
      return count;
    };
    return this.db.transaction(() => insert(nodes, parentId));
  }

  /** Portable tree: the bar as a `toolbar` folder followed by the contents of `other`. */
  exportTree(): BookmarkTreeNode[] {
    const build = (folderId: string): BookmarkTreeNode[] =>
      this.children(folderId).map((node) => {
        const out: BookmarkTreeNode = { kind: node.kind, title: node.title };
        if (node.createdAt > 0) out.addedAt = node.createdAt;
        if (node.kind === 'bookmark') out.url = node.url ?? '';
        else out.children = build(node.id);
        return out;
      });
    return [{ kind: 'folder', title: 'Bookmarks bar', toolbar: true, children: build('bar') }, ...build('other')];
  }

  // Internals --------------------------------------------------------------

  private requireNode(id: string): BookmarkNode {
    const node = this.get(id);
    if (!node) throw new Error(`Bookmark not found: ${id}`);
    return node;
  }

  private requireFolder(id: string): BookmarkNode {
    const node = this.requireNode(id);
    if (node.kind !== 'folder') throw new Error(`Not a folder: ${id}`);
    return node;
  }

  /** Makes room at `index` (clamped) in a folder and returns the final index. */
  private openSlot(parentId: string, index: number | undefined): number {
    const count = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM bookmarks WHERE parent_id = ?', [parentId])!.n;
    const target = index === undefined ? count : Math.min(Math.max(0, Math.floor(index)), count);
    if (target < count) {
      this.db.run('UPDATE bookmarks SET position = position + 1 WHERE parent_id = ? AND position >= ?', [
        parentId,
        target,
      ]);
    }
    return target;
  }

  private closeGap(parentId: string, index: number): void {
    this.db.run('UPDATE bookmarks SET position = position - 1 WHERE parent_id = ? AND position > ?', [
      parentId,
      index,
    ]);
  }
}
