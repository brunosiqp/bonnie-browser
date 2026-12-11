import type { OsDownloads } from './types';

/** Nothing is marked and no file is handed to a system without a layer. */
export const downloads: OsDownloads = {
  hasOriginMark: false,
  writeOriginMark: () => 'not-applicable',
  open: async () => 'unsupported',
  showInFolder: () => 'unsupported',
};
