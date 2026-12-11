import type { Catalog } from '../message';

/** Bookmarks: the page, the names of the built-in folders and the import and export dialogs. */
export const bookmarks = {
  'bookmarks.title': 'Bookmarks',
  'bookmarks.importHtml': 'Import HTML…',
  'bookmarks.exportHtml': 'Export HTML…',
  'bookmarks.empty': 'Press Ctrl+D on any page to bookmark it.',
  'bookmarks.remove': 'Remove bookmark',
  'bookmarks.items': { one: '{count} item', other: '{count} items' },

  'bookmarks.folder.favorites': 'Favorites',
  'bookmarks.folder.other': 'Other Bookmarks',
  'bookmarks.folder.readingList': 'Reading List',

  'bookmarks.import.dialogTitle': 'Import Bookmarks',
  'bookmarks.export.dialogTitle': 'Export Bookmarks',
  'bookmarks.fileType': 'Bookmarks',
} as const satisfies Catalog;
