export { BrowserStore, type BrowserStoreOptions } from './store.js';
export { SCHEMA_VERSION } from './migrations.js';
export type { Clock } from './db.js';

export {
  HistoryRepository,
  type HistoryEntry,
  type HistoryVisit,
  type VisitInput,
  type VisitTransition,
} from './history.js';
export {
  BookmarksRepository,
  BOOKMARK_ROOTS,
  type AddBookmarkInput,
  type BookmarkNode,
  type BookmarkRootId,
} from './bookmarks.js';
export { DownloadsRepository, type DownloadRecord, type DownloadState, type DownloadUpsert } from './downloads.js';
export { PasswordsRepository, normalizeOrigin, type PasswordEntry, type SavePasswordInput } from './passwords.js';
export {
  SiteSettingsRepository,
  DEFAULT_PERMISSIONS,
  DEFAULT_ZOOM,
  MIN_ZOOM,
  MAX_ZOOM,
  type KnownPermission,
  type PermissionName,
  type PermissionValue,
  type SitePermission,
} from './site-settings.js';
export {
  SettingsRepository,
  DEFAULT_SETTINGS,
  type BarLayout,
  type HomeSection,
  type SettingKey,
  type Settings,
  type ThemeSetting,
} from './settings.js';
export {
  SearchEnginesRepository,
  DEFAULT_SEARCH_ENGINES,
  DEFAULT_SEARCH_ENGINE_ID,
  fillSearchTemplate,
  inputToUrl,
  resolveInput,
  type ResolvedInput,
  type SearchEngine,
} from './search-engines.js';
export {
  SessionStateRepository,
  MAX_CLOSED_TABS,
  type ClosedTab,
  type SavedSession,
  type SessionNavigationEntry,
  type SessionSnapshot,
  type SessionTab,
  type SessionWindow,
} from './session-state.js';
export {
  PrivacyStatsRepository,
  localDay,
  type BlockedKind,
  type PrivacyDaySummary,
  type PrivacyDomainSummary,
  type PrivacySummary,
} from './privacy-stats.js';

export type { BookmarkTreeNode, ImportedPassword, ImportedVisit } from './import/types.js';
export { parseBookmarksHtml, exportBookmarksHtml } from './import/bookmarks-html.js';
export { parseCsv, parsePasswordsCsv } from './import/passwords-csv.js';
export {
  importChromiumHistory,
  importChromiumBookmarksJson,
  locateChromiumProfiles,
  chromiumTimeToUnixMs,
  unixMsToChromiumTime,
  type ChromiumProfile,
  type ImportHistoryOptions,
} from './import/chromium.js';
