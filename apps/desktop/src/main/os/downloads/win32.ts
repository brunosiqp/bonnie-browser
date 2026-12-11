import { existingMarkIsStricter, zoneIdentifierText } from '../../../shared/origin-mark';
import type { OsDownloads } from './types';

/** Path of the stream that holds the mark of a file. */
export function markStreamPath(file: string): string {
  return `${file}:Zone.Identifier`;
}

export const downloads: OsDownloads = {
  hasOriginMark: true,

  /** Writes the `Zone.Identifier` stream of the file; a mark that is already more restrictive is left as it is. */
  writeOriginMark(file, mark, fs) {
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
  },

  async open(path, shell) {
    return (await shell.openPath(path)) ? 'failed' : 'opened';
  },

  showInFolder(path, shell) {
    shell.showItemInFolder(path);
    return 'shown';
  },
};
