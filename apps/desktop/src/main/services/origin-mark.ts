import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { OriginMark } from '../../shared/origin-mark';
import { hostPlatform, osFor } from '../os';
import type { MarkFileSystem, MarkResult } from '../os/downloads/types';

export { markStreamPath } from '../os/downloads/win32';
export type { MarkFileSystem, MarkResult };

const realFileSystem: MarkFileSystem = {
  exists: (path) => existsSync(path),
  read: (path) => readFileSync(path, 'utf8'),
  write: (path, text) => writeFileSync(path, text, 'utf8'),
};

/**
 * Marks a downloaded file as coming from the internet, the way the operating system does it.
 * Systems without such a mark answer `not-applicable` and nothing is done. Throws when the
 * mark cannot be written; the file itself is never touched.
 */
export function writeOriginMark(file: string, mark: OriginMark, platform: NodeJS.Platform = hostPlatform, fs: MarkFileSystem = realFileSystem): MarkResult {
  return osFor(platform).downloads.writeOriginMark(file, mark, fs);
}
