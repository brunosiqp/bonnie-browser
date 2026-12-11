import type { Catalog } from '../message';

/** The History page. */
export const history = {
  'history.title': 'History',
  'history.search': 'Search history',
  'history.clear': 'Clear History…',
  'history.clear.confirm': 'Clear all browsing history?',
  'history.empty': 'Pages you visit will appear here.',
  'history.noMatches': 'No matches.',
  'history.remove': 'Remove from history',
} as const satisfies Catalog;
