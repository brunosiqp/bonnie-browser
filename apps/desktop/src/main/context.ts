import { app, ipcMain, nativeTheme, session, type Session } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultUiSettings, type Suggestion, type ThemeMode, type UiCommand, type UiSettings } from '../shared/types';
import { looksLikeUrl, resolveInput, searchUrlFor } from './input';
import { registerInternalProtocol } from './internal';
import { BrowserWindowController, type SavedWindow, type WindowOptions } from './window';

/** Data operations the window controller needs. Backed by the profile database. */
export interface DataLayer {
  isBookmarked(url: string): boolean;
  toggleBookmark(url: string, title: string): void;
  recordVisit(url: string, title: string): void;
  updateTitle(url: string, title: string): void;
  suggest(text: string, tabs: { id: string; title: string; url: string }[]): Suggestion[];
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

export class AppContext {
  readonly windows = new Set<BrowserWindowController>();
  readonly translucent: boolean;
  readonly iconPath: string;
  readonly userData: string;
  data: DataLayer;
  private uiSettings: UiSettings;
  private readonly prepared = new WeakSet<Session>();
  private saveTimer: NodeJS.Timeout | null = null;
  private quitting = false;
  private lastSession: SavedWindow[] = [];

  constructor(data: DataLayer) {
    this.data = data;
    this.userData = app.getPath('userData');
    mkdirSync(this.userData, { recursive: true });
    this.uiSettings = { ...defaultUiSettings, ...readJson<Partial<UiSettings>>(this.settingsFile, {}) };
    this.translucent = process.platform === 'win32' && process.env['BONNIE_OPAQUE'] !== '1';
    this.iconPath = join(__dirname, '../../resources/icon.png');
    this.applyTheme();
    nativeTheme.on('updated', () => this.broadcast());
    ipcMain.handle('bonnie:cmd', (event, command: UiCommand) => {
      const controller = [...this.windows].find((w) => w.ui.webContents === event.sender);
      if (!controller || typeof command !== 'object' || command === null || typeof command.type !== 'string') {
        throw new Error('Rejected command from an unknown sender');
      }
      return controller.handle(command);
    });
    app.on('before-quit', () => {
      this.quitting = true;
      this.saveSessionNow();
    });
  }

  private get settingsFile(): string {
    return join(this.userData, 'ui-settings.json');
  }

  private get sessionFile(): string {
    return join(this.userData, 'session.json');
  }

  // ------------------------------------------------------------ sessions

  private prepare(ses: Session): Session {
    if (this.prepared.has(ses)) return ses;
    this.prepared.add(ses);
    registerInternalProtocol(ses, join(__dirname, '../renderer'));
    // Present as a regular Chromium browser: embedded-shell tokens break some sign-in flows.
    ses.setUserAgent(
      ses
        .getUserAgent()
        .replace(/\sElectron\/\S+/i, '')
        .replace(/\s@?bonnie\S*\/\S+/i, ''),
    );
    return ses;
  }

  profile(): { id: string; name: string } {
    return { id: 'default', name: 'Personal' };
  }

  profileSession(): Session {
    return this.prepare(session.fromPartition(`persist:profile-${this.profile().id}`));
  }

  createPrivateSession(): Session {
    return this.prepare(session.fromPartition(`private-${randomUUID()}`));
  }

  // ------------------------------------------------------------- windows

  openWindow(options: WindowOptions): BrowserWindowController {
    const controller = new BrowserWindowController(this, options);
    this.windows.add(controller);
    return controller;
  }

  openUrls(urls: string[]): void {
    const target = [...this.windows].find((w) => !w.isPrivate);
    if (!target) {
      this.openWindow({ urls });
      return;
    }
    for (const url of urls) target.addTab(url);
    if (target.win.isMinimized()) target.win.restore();
    target.win.focus();
  }

  restoreOrOpen(urls: string[]): void {
    const saved = readJson<{ windows: SavedWindow[]; clean?: boolean }>(this.sessionFile, { windows: [] });
    const windows = saved.windows.filter((w) => w.tabs.length > 0);
    if (windows.length === 0) {
      this.openWindow({ urls });
      return;
    }
    windows.forEach((restore, index) => {
      const controller = this.openWindow({ restore });
      if (index === 0) for (const url of urls) controller.addTab(url);
    });
  }

  windowClosed(controller: BrowserWindowController): void {
    if (!this.quitting && !controller.isPrivate) {
      // Keep the last regular window so the next start restores it.
      const regular = [...this.windows].filter((w) => !w.isPrivate);
      if (regular.length === 1) this.saveSessionNow();
    }
    this.windows.delete(controller);
    if (!this.quitting && [...this.windows].some((w) => !w.isPrivate)) this.scheduleSessionSave();
  }

  quit(): void {
    this.quitting = true;
    this.saveSessionNow();
    app.quit();
  }

  scheduleSessionSave(): void {
    if (this.saveTimer || this.quitting) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSessionNow();
    }, 1500);
  }

  private saveSessionNow(): void {
    const windows = [...this.windows].filter((w) => !w.isPrivate && !w.win.isDestroyed()).map((w) => w.snapshot());
    if (windows.length > 0) this.lastSession = windows;
    try {
      writeJsonAtomic(this.sessionFile, { windows: this.lastSession });
    } catch {
      /* best effort: the profile directory may be going away during shutdown */
    }
  }

  // ------------------------------------------------------------ settings

  settings(): UiSettings {
    return this.uiSettings;
  }

  theme(): ThemeMode {
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  }

  updateSettings(patch: Partial<UiSettings>): void {
    const allowed = Object.keys(defaultUiSettings) as (keyof UiSettings)[];
    const clean: Partial<UiSettings> = {};
    for (const key of allowed) {
      if (key in patch && typeof patch[key] === typeof defaultUiSettings[key]) {
        (clean as Record<string, unknown>)[key] = patch[key];
      }
    }
    this.uiSettings = { ...this.uiSettings, ...clean };
    writeJsonAtomic(this.settingsFile, this.uiSettings);
    this.applyTheme();
    this.broadcast();
  }

  private applyTheme(): void {
    nativeTheme.themeSource = this.uiSettings.theme;
  }

  broadcast(): void {
    for (const controller of this.windows) controller.pushState();
  }
}

/** Minimal data layer used until the profile database is attached. */
export function memoryDataLayer(engine: () => string): DataLayer {
  const bookmarks = new Map<string, string>();
  const visits = new Map<string, { title: string; count: number; last: number }>();
  return {
    isBookmarked: (url) => bookmarks.has(url),
    toggleBookmark: (url, title) => void (bookmarks.has(url) ? bookmarks.delete(url) : bookmarks.set(url, title)),
    recordVisit: (url, title) => {
      if (!/^https?:/.test(url)) return;
      const entry = visits.get(url) ?? { title, count: 0, last: 0 };
      visits.set(url, { title: title || entry.title, count: entry.count + 1, last: Date.now() });
    },
    updateTitle: (url, title) => {
      const entry = visits.get(url);
      if (entry) entry.title = title;
    },
    suggest: (text, tabs) => {
      const query = text.trim().toLowerCase();
      if (!query) return [];
      const out: Suggestion[] = [];
      if (looksLikeUrl(text)) out.push({ kind: 'url', title: text.trim(), url: resolveInput(text, engine()) });
      out.push({ kind: 'search', title: text.trim(), url: searchUrlFor(text.trim(), engine()) });
      for (const tab of tabs) {
        if (`${tab.title} ${tab.url}`.toLowerCase().includes(query)) out.push({ kind: 'tab', title: tab.title, url: tab.url, tabId: tab.id });
      }
      const matches = [...visits.entries()]
        .filter(([url, v]) => `${v.title} ${url}`.toLowerCase().includes(query))
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 6);
      for (const [url, v] of matches) out.push({ kind: bookmarks.has(url) ? 'bookmark' : 'history', title: v.title || url, url });
      return out.slice(0, 9);
    },
  };
}
