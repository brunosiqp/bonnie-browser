/** Types shared between the main process, the preload scripts and the renderers. */
import type { LanguageSetting, Locale } from './i18n/locale';

export type ThemeMode = 'light' | 'dark';
export type ToolbarLayout = 'compact' | 'separate';
export type WindowControlsStyle = 'mac' | 'windows';

export interface UiSettings {
  theme: 'system' | ThemeMode;
  accent: string;
  toolbarLayout: ToolbarLayout;
  windowControls: WindowControlsStyle;
  sidebarOpen: boolean;
  sidebarPanel: SidebarPanel;
  showBookmarksBar: boolean;
  searchEngine: string;
  /** Interface language: the one of the system, or one chosen in Settings. */
  language: LanguageSetting;
}

export type SidebarPanel = 'tabs' | 'bookmarks' | 'reading-list' | 'history' | 'agent';

export const defaultUiSettings: UiSettings = {
  theme: 'system',
  accent: '#0a84ff',
  toolbarLayout: 'compact',
  windowControls: 'mac',
  sidebarOpen: false,
  sidebarPanel: 'tabs',
  showBookmarksBar: false,
  searchEngine: 'duckduckgo',
  language: 'system',
};

/**
 * What the interface shows of a user profile: the person's own browsing data, kept apart from
 * every other user profile. Not to be confused with the "profiles" of the agent platform,
 * which are saved states of agent sessions.
 */
export interface UserProfileSummary {
  id: string;
  username: string;
  displayName: string;
  color: string;
  avatar: string | null;
  /** True while the name was given by the app and not yet confirmed by the person. */
  needsReview: boolean;
}

/** A user profile as listed in Settings. */
export interface UserProfileListEntry extends UserProfileSummary {
  /** True for the user profile of the window that asked. */
  current: boolean;
  /** Number of windows of this user profile that are open. */
  windows: number;
}

export interface TabGroup {
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
}

export interface TabState {
  id: string;
  url: string;
  /** URL as shown in the address field (empty for the start page). */
  displayUrl: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  pinned: boolean;
  muted: boolean;
  audible: boolean;
  suspended: boolean;
  groupId: string | null;
  security: 'secure' | 'insecure' | 'internal' | 'local' | 'neutral';
  zoom: number;
  bookmarked: boolean;
}

export interface WindowState {
  windowId: number;
  tabs: TabState[];
  groups: TabGroup[];
  activeTabId: string | null;
  isPrivate: boolean;
  /** Id of the agent session driving this window, when there is one. */
  agentSession: string | null;
  maximized: boolean;
  fullscreen: boolean;
  focused: boolean;
  theme: ThemeMode;
  settings: UiSettings;
  closedTabs: number;
  /** The user profile the window belongs to; null in the window of an agent session. */
  userProfile: UserProfileSummary | null;
  /** The interface language in effect. */
  locale: Locale;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Suggestion {
  kind: 'url' | 'search' | 'history' | 'bookmark' | 'tab';
  title: string;
  url: string;
  tabId?: string;
}

/** Commands the browser chrome can send to the main process. */
export type UiCommand =
  | { type: 'ready' }
  | { type: 'set-content-bounds'; bounds: Rect; radius?: number }
  | { type: 'overlay'; on: boolean }
  | { type: 'tab-new'; url?: string; background?: boolean; groupId?: string }
  | { type: 'tab-close'; id: string }
  | { type: 'tab-activate'; id: string }
  | { type: 'tab-move'; id: string; index: number }
  | { type: 'tab-pin'; id: string; pinned: boolean }
  | { type: 'tab-mute'; id: string; muted: boolean }
  | { type: 'tab-duplicate'; id: string }
  | { type: 'tab-reopen' }
  | { type: 'tab-close-others'; id: string }
  | { type: 'tab-group'; id: string; groupId: string | null }
  | { type: 'group-create'; name: string; color: string; tabIds: string[] }
  | { type: 'group-update'; id: string; name?: string; color?: string; collapsed?: boolean }
  | { type: 'group-remove'; id: string }
  | { type: 'navigate'; input: string; id?: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload'; hard?: boolean }
  | { type: 'stop' }
  | { type: 'find'; text: string; forward?: boolean; next?: boolean }
  | { type: 'find-stop' }
  | { type: 'zoom'; delta: number | 'reset' }
  | { type: 'window'; action: 'minimize' | 'maximize' | 'close' | 'fullscreen' }
  | { type: 'window-new'; private?: boolean }
  | { type: 'settings-set'; patch: Partial<UiSettings> }
  | { type: 'suggest'; text: string }
  | { type: 'bookmark-toggle' }
  | { type: 'devtools' }
  | { type: 'print' }
  | { type: 'tab-context-menu'; id: string }
  | { type: 'app-menu'; x: number; y: number }
  | { type: 'app-menu-model' }
  | { type: 'thumbnails' }
  | { type: 'open-internal'; page: InternalPage }
  | { type: 'sidebar-data'; panel: SidebarPanel }
  | { type: 'favorites' }
  | { type: 'reading-add' }
  | { type: 'reading-toggle'; id: string; read: boolean }
  | { type: 'reader' }
  | { type: 'pip' }
  | { type: 'share'; x: number; y: number }
  | { type: 'agent-focus'; id: string };

export interface SidebarItem {
  id: string;
  title: string;
  url?: string;
  detail?: string;
  read?: boolean;
  children?: SidebarItem[];
}

export type InternalPage =
  | 'newtab'
  | 'settings'
  | 'history'
  | 'bookmarks'
  | 'downloads'
  | 'passwords'
  | 'extensions'
  | 'dashboard'
  | 'diagnostics'
  | 'about';

/** Events pushed from the main process to the browser chrome. */
export type UiEvent =
  | { type: 'state'; state: WindowState }
  | { type: 'focus-address' }
  | { type: 'find-open' }
  | { type: 'find-result'; active: number; matches: number }
  | { type: 'toggle-sidebar' }
  | { type: 'show-overview' }
  | { type: 'toast'; message: string };

export interface BonnieUiApi {
  cmd<T = unknown>(command: UiCommand): Promise<T>;
  onEvent(listener: (event: UiEvent) => void): () => void;
  /** The interface language when the chrome was loaded; later changes arrive with the window state. */
  locale: Locale;
}

export const INTERNAL_SCHEME = 'bonnie';
export const NEWTAB_URL = 'bonnie://newtab/';
