import type { Catalog } from '../message';

/** Downloads: the page and the notices about finished downloads. */
export const downloads = {
  'downloads.title': 'Downloads',
  'downloads.clear': 'Clear List',
  'downloads.empty': 'Files you download will appear here.',
  'downloads.progress': '{received} of {total} · {percent}%',
  'downloads.state.cancelled': 'cancelled',
  'downloads.state.interrupted': 'interrupted',
  'downloads.state.paused': 'paused',
  'downloads.open': 'Open',
  'downloads.showInFolder': 'Show in Folder',
  'downloads.cancel': 'Cancel',
  'downloads.remove': 'Remove from list',

  'downloads.warning.unmarked': 'This file could not be marked as downloaded from the internet. Windows will not warn before opening it.',
  'downloads.toast.done': 'Downloaded {filename}',
  'downloads.toast.doneUnmarked': 'Downloaded {filename}, but it could not be marked as coming from the internet',
  'downloads.toast.privateUnmarked': 'A download could not be marked as coming from the internet',
} as const satisfies Catalog;
