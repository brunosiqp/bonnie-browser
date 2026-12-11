import type { bookmarks as source } from '../en-US/bookmarks';
import type { SameKeys } from '../message';

export const bookmarks = {
  'bookmarks.title': 'Favoritos',
  'bookmarks.importHtml': 'Importar HTML…',
  'bookmarks.exportHtml': 'Exportar HTML…',
  'bookmarks.empty': 'Pressione Ctrl+D em qualquer página para adicioná-la aos favoritos.',
  'bookmarks.remove': 'Remover dos favoritos',
  'bookmarks.items': { one: '{count} item', other: '{count} itens' },

  'bookmarks.folder.favorites': 'Barra de favoritos',
  'bookmarks.folder.other': 'Outros favoritos',
  'bookmarks.folder.readingList': 'Lista de leitura',

  'bookmarks.import.dialogTitle': 'Importar favoritos',
  'bookmarks.export.dialogTitle': 'Exportar favoritos',
  'bookmarks.fileType': 'Favoritos',
} satisfies SameKeys<typeof source>;
