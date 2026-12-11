import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { existingMarkIsStricter, zoneIdentifierText, type OriginMark } from '../../shared/origin-mark';

/** File system calls the mark needs; replaced in tests. */
export interface MarkFileSystem {
  exists(path: string): boolean;
  read(path: string): string;
  write(path: string, text: string): void;
}

const realFileSystem: MarkFileSystem = {
  exists: (path) => existsSync(path),
  read: (path) => readFileSync(path, 'utf8'),
  write: (path, text) => writeFileSync(path, text, 'utf8'),
};

export type MarkResult = 'written' | 'kept-stricter' | 'not-applicable';

/** Path of the stream that holds the mark of a file. */
export function markStreamPath(file: string): string {
  return `${file}:Zone.Identifier`;
}

/**
 * Marks a downloaded file as coming from the internet. On Windows this writes the
 * `Zone.Identifier` stream of the file; a mark that is already more restrictive is left as it
 * is. Other systems have no such stream and nothing is done. Throws when the mark cannot be
 * written; the file itself is never touched.
 */
export function writeOriginMark(file: string, mark: OriginMark, platform: NodeJS.Platform = process.platform, fs: MarkFileSystem = realFileSystem): MarkResult {
  if (platform !== 'win32') return 'not-applicable';
  if (!fs.exists(file)) throw new Error('the downloaded file is not there');
  const stream = markStreamPath(file);
  let existing: string | null = null;
  try {
    existing = fs.read(stream);
  } catch {
    // No stream yet.
  }
  if (existingMarkIsStricter(existing)) return 'kept-stricter';
  fs.write(stream, zoneIdentifierText(mark));
  return 'written';
}
