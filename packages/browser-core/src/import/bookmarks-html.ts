import type { BookmarkTreeNode } from './types.js';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function encodeEntities(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([a-z_][\w:-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    attributes[match[1]!.toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

function textContent(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, '')).trim();
}

function secondsToMs(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  return seconds > 0 ? seconds * 1000 : undefined;
}

/**
 * Parses a Netscape Bookmark File. Returns the top-level nodes; the folder
 * that holds the bookmarks bar, if any, carries `toolbar: true`.
 */
export function parseBookmarksHtml(html: string): BookmarkTreeNode[] {
  const root: BookmarkTreeNode[] = [];
  const stack: BookmarkTreeNode[][] = [root];
  let pendingFolder: BookmarkTreeNode | null = null;

  const pattern = /<(h3|a)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<(\/?)dl\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html))) {
    const current = stack[stack.length - 1]!;
    const tag = match[1]?.toLowerCase();
    if (tag === 'h3') {
      const attributes = parseAttributes(match[2] ?? '');
      const folder: BookmarkTreeNode = { kind: 'folder', title: textContent(match[3] ?? ''), children: [] };
      const addedAt = secondsToMs(attributes.add_date);
      if (addedAt !== undefined) folder.addedAt = addedAt;
      if (attributes.personal_toolbar_folder?.toLowerCase() === 'true') folder.toolbar = true;
      current.push(folder);
      pendingFolder = folder;
    } else if (tag === 'a') {
      const attributes = parseAttributes(match[2] ?? '');
      const url = attributes.href;
      if (!url) continue;
      const bookmark: BookmarkTreeNode = { kind: 'bookmark', title: textContent(match[3] ?? ''), url };
      const addedAt = secondsToMs(attributes.add_date);
      if (addedAt !== undefined) bookmark.addedAt = addedAt;
      current.push(bookmark);
    } else if (match[4] === '/') {
      if (stack.length > 1) stack.pop();
      pendingFolder = null;
    } else {
      // An opening <DL> belongs to the folder heading right before it; the
      // very first one is the document's own list.
      if (pendingFolder) {
        stack.push(pendingFolder.children!);
        pendingFolder = null;
      } else if (stack.length > 1 || root.length > 0) {
        // A list without a heading: keep its items in the current folder.
        stack.push(current);
      }
    }
  }
  return root;
}

/** Serialises a bookmark tree as a Netscape Bookmark File. */
export function exportBookmarksHtml(tree: BookmarkTreeNode[]): string {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  const write = (nodes: BookmarkTreeNode[], depth: number): void => {
    const pad = '    '.repeat(depth);
    for (const node of nodes) {
      const date = node.addedAt ? ` ADD_DATE="${Math.floor(node.addedAt / 1000)}"` : '';
      if (node.kind === 'folder') {
        const toolbar = node.toolbar ? ' PERSONAL_TOOLBAR_FOLDER="true"' : '';
        lines.push(`${pad}<DT><H3${date}${toolbar}>${encodeEntities(node.title)}</H3>`);
        lines.push(`${pad}<DL><p>`);
        write(node.children ?? [], depth + 1);
        lines.push(`${pad}</DL><p>`);
      } else {
        lines.push(`${pad}<DT><A HREF="${encodeEntities(node.url ?? '')}"${date}>${encodeEntities(node.title)}</A>`);
      }
    }
  };
  write(tree, 1);
  lines.push('</DL><p>', '');
  return lines.join('\n');
}
