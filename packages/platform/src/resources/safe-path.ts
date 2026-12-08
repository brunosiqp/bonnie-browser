import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '../errors.js';

const FORBIDDEN_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Turns a client supplied path into clean, forward-slash separated segments
 * relative to some root. Anything that could leave the root or that the file
 * system would reinterpret (parent segments, drive letters, device names,
 * control characters) is refused rather than repaired.
 */
export function normalizeRelativePath(input: string, options: { allowEmpty?: boolean } = {}): string {
  if (typeof input !== 'string' || input.length > 1024) throw ApiError.badRequest('Invalid path.');
  const segments: string[] = [];
  for (const segment of input.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') throw ApiError.badRequest('The path must not contain parent directory segments.');
    if (FORBIDDEN_CHARS.test(segment) || RESERVED_NAMES.test(segment) || /[. ]$/.test(segment) || segment.length > 255) {
      throw ApiError.badRequest(`Invalid path segment: ${JSON.stringify(segment.slice(0, 60))}`);
    }
    segments.push(segment);
  }
  if (segments.length === 0 && !options.allowEmpty) throw ApiError.badRequest('A path is required.');
  if (segments.length > 64) throw ApiError.badRequest('The path is nested too deeply.');
  return segments.join('/');
}

function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return process.platform === 'win32'
    ? candidate.toLowerCase().startsWith(prefix.toLowerCase())
    : candidate.startsWith(prefix);
}

/**
 * Resolves a relative path below `root` and proves it stays there, including
 * through symbolic links in the part of the path that already exists.
 */
export async function resolveInside(root: string, relative: string, options: { allowEmpty?: boolean } = {}): Promise<string> {
  const clean = normalizeRelativePath(relative, options);
  const base = path.resolve(root);
  const full = clean ? path.resolve(base, ...clean.split('/')) : base;
  if (!isInside(base, full)) throw ApiError.badRequest('The path leaves its root directory.');
  const realBase = await realpath(base);
  let probe = full;
  for (;;) {
    try {
      const real = await realpath(probe);
      if (!isInside(realBase, real)) throw ApiError.badRequest('The path leaves its root directory.');
      break;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const parent = path.dirname(probe);
      if (parent === probe) throw ApiError.badRequest('Invalid path.');
      probe = parent;
    }
  }
  return full;
}

/** A single safe file name derived from an untrusted one (uploads, downloads). */
export function safeFileName(input: string | undefined, fallback = 'file'): string {
  const base = (input ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  let name = base.replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_').replace(/[. ]+$/, '').trim();
  if (name.length > 200) {
    const extension = path.extname(name).slice(0, 20);
    name = name.slice(0, 200 - extension.length) + extension;
  }
  if (!name || name === '.' || name === '..' || RESERVED_NAMES.test(name)) return fallback;
  return name;
}

const CONTENT_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function contentTypeOf(fileName: string): string | null {
  return CONTENT_TYPES[path.extname(fileName).toLowerCase()] ?? null;
}

/** `Content-Disposition` value that survives any file name. */
export function attachmentHeader(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
