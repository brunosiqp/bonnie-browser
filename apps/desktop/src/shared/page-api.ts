/** Contract between internal pages (bonnie://) and the main process. */
import type { Locale } from './i18n/locale';

export interface SiteLink {
  title: string;
  url: string;
  visits?: number;
}

export interface StartPageSections {
  favorites: boolean;
  frequent: boolean;
  privacy: boolean;
  readingList: boolean;
}

export type Wallpaper = 'none' | 'aurora' | 'dune' | 'tide' | 'ember';

export interface StartPageData {
  favorites: SiteLink[];
  frequent: SiteLink[];
  readingList: (SiteLink & { id: string; read: boolean })[];
  privacy: { days: number; blocked: number; sites: number; top: { domain: string; count: number }[]; enabled: boolean };
  sections: StartPageSections;
  wallpaper: Wallpaper;
  isPrivate: boolean;
}

export interface HistoryEntry {
  url: string;
  title: string;
  at: number;
}

export interface BookmarkNode {
  id: string;
  title: string;
  url?: string;
  read?: boolean;
  children?: BookmarkNode[];
}

export interface DownloadEntry {
  id: string;
  url: string;
  filename: string;
  path: string;
  totalBytes: number;
  receivedBytes: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' | 'paused';
  startedAt: number;
  /** Set when the file could not be marked as downloaded from the internet. */
  warning?: string;
}

export interface PasswordEntry {
  id: string;
  origin: string;
  username: string;
}

export interface AppInfo {
  version: string;
  chromium: string;
  electron: string;
  node: string;
  platform: string;
  userData: string;
  isDefaultBrowser: boolean;
  packaged: boolean;
}

export interface PlatformInfo {
  running: boolean;
  url: string;
  apiKey: string;
  mcpCommand: string;
}

export interface PageBridge {
  /** The interface language when the page was loaded. */
  locale: Locale;
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  on(listener: (event: { type: string; [key: string]: unknown }) => void): () => void;
}