import type { OsDownloads } from './types';

export const downloads: OsDownloads = {
  /** Linux file systems have no mark the system reads before opening a file. */
  hasOriginMark: false,
  writeOriginMark: () => 'not-applicable',

  async open(path, shell) {
    return (await shell.openPath(path)) ? 'failed' : 'opened';
  },

  showInFolder(path, shell) {
    shell.showItemInFolder(path);
    return 'shown';
  },
};
