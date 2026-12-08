import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.txt', '.rst']);
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'out', 'coverage']);
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 1_000_000;

export interface DocSection {
  file: string;
  heading: string;
  /** 1-based line where the section starts. */
  line: number;
  text: string;
}

export interface DocHit {
  file: string;
  heading: string;
  line: number;
  score: number;
  excerpt: string;
}

async function collect(target: string, out: string[]): Promise<void> {
  if (out.length >= MAX_FILES) return;
  let info;
  try {
    info = await stat(target);
  } catch {
    return;
  }
  if (info.isFile()) {
    if (EXTENSIONS.has(path.extname(target).toLowerCase()) && info.size <= MAX_FILE_BYTES) out.push(target);
    return;
  }
  if (!info.isDirectory()) return;
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory() && (SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.'))) continue;
    await collect(path.join(target, entry.name), out);
  }
}

/** Splits a document into sections at its headings. */
export function splitSections(file: string, content: string): DocSection[] {
  const sections: DocSection[] = [];
  let heading = path.basename(file);
  let start = 1;
  let buffer: string[] = [];
  let fenced = false;
  const flush = (): void => {
    const body = buffer.join('\n').trim();
    if (body) sections.push({ file, heading, line: start, text: body });
    buffer = [];
  };
  content.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      flush();
      heading = match[1] ?? heading;
      start = index + 1;
    }
    buffer.push(line);
  });
  flush();
  return sections;
}

function tokenize(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
}

function excerptOf(body: string, terms: string[], width = 320): string {
  const lower = body.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const from = Math.max(0, (at < 0 ? 0 : at) - 80);
  const slice = body.slice(from, from + width).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '...' : ''}${slice}${from + width < body.length ? '...' : ''}`;
}

/** Loads every documentation file under the given files and directories. */
export async function loadSections(paths: string[]): Promise<DocSection[]> {
  const files: string[] = [];
  for (const target of paths) await collect(path.resolve(target), files);
  const sections: DocSection[] = [];
  for (const file of files) {
    try {
      sections.push(...splitSections(file, await readFile(file, 'utf8')));
    } catch {
      /* unreadable files are skipped */
    }
  }
  return sections;
}

/**
 * Ranks sections by how often the query terms occur, with extra weight for
 * terms in the heading and for sections that contain every term.
 */
export function rankSections(sections: DocSection[], query: string, limit = 5): DocHit[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return [];
  const hits: DocHit[] = [];
  for (const section of sections) {
    const heading = section.heading.toLowerCase();
    const body = section.text.toLowerCase();
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      let count = 0;
      for (let at = body.indexOf(term); at >= 0 && count < 20; at = body.indexOf(term, at + term.length)) count += 1;
      const inHeading = heading.includes(term);
      if (count > 0 || inHeading) matched += 1;
      score += Math.min(count, 5) + (inHeading ? 4 : 0);
    }
    if (matched === 0) continue;
    if (matched === terms.length) score += 5 * terms.length;
    if (body.includes(query.toLowerCase().trim())) score += 6;
    // Long sections collect incidental matches; favour focused ones slightly.
    score = score / (1 + Math.log10(1 + section.text.length / 2000));
    hits.push({
      file: section.file,
      heading: section.heading,
      line: section.line,
      score: Math.round(score * 100) / 100,
      excerpt: excerptOf(section.text, terms),
    });
  }
  hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
  return hits.slice(0, Math.max(1, limit));
}

export async function searchDocs(paths: string[], query: string, limit = 5): Promise<DocHit[]> {
  return rankSections(await loadSections(paths), query, limit);
}
