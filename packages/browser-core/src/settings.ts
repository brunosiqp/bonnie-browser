import type { Db } from './db.js';

export type BarLayout = 'top' | 'side' | 'compact';
export type ThemeSetting = 'system' | 'light' | 'dark';
export type HomeSection = 'search' | 'top-sites' | 'bookmarks' | 'reading-list' | 'recent-tabs' | 'privacy-report';

/** Typed user preferences. Add a key here together with its default below. */
export interface Settings {
  /** Id of the default search engine. */
  searchEngine: string;
  /** Where the tab and address bar live. */
  barLayout: BarLayout;
  theme: ThemeSetting;
  /** Accent colour as a CSS hex value. */
  accentColor: string;
  /** URL opened by the home button and new windows. */
  homepage: string;
  /** Sections shown on the home page, in order. */
  homeSections: HomeSection[];
  showBookmarksBar: boolean;
  restoreSession: boolean;
  searchSuggestions: boolean;
  blockTrackers: boolean;
  blockAds: boolean;
  /** Empty means the operating system's downloads folder. */
  downloadDirectory: string;
  askWhereToSave: boolean;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze<Settings>({
  searchEngine: 'duckduckgo',
  barLayout: 'top',
  theme: 'system',
  accentColor: '#3b82f6',
  homepage: 'bonnie://home',
  homeSections: ['search', 'top-sites', 'bookmarks', 'reading-list', 'privacy-report'],
  showBookmarksBar: true,
  restoreSession: true,
  searchSuggestions: true,
  blockTrackers: true,
  blockAds: true,
  downloadDirectory: '',
  askWhereToSave: false,
});

export type SettingKey = keyof Settings;

function isKnownKey(key: string): key is SettingKey {
  return Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key);
}

export class SettingsRepository {
  constructor(private readonly db: Db) {}

  /** The stored value, or the default when unset or unreadable. */
  get<K extends SettingKey>(key: K): Settings[K] {
    const row = this.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]);
    if (!row) return structuredClone(DEFAULT_SETTINGS[key]);
    try {
      const value = JSON.parse(row.value) as unknown;
      const fallback = DEFAULT_SETTINGS[key];
      const sameShape = typeof value === typeof fallback && Array.isArray(value) === Array.isArray(fallback);
      return sameShape ? (value as Settings[K]) : structuredClone(fallback);
    } catch {
      return structuredClone(DEFAULT_SETTINGS[key]);
    }
  }

  set<K extends SettingKey>(key: K, value: Settings[K]): void {
    if (!isKnownKey(key)) throw new Error(`Unknown setting: ${String(key)}`);
    this.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
      key,
      JSON.stringify(value),
    ]);
  }

  /** Applies several settings atomically. */
  update(values: Partial<Settings>): void {
    this.db.transaction(() => {
      for (const [key, value] of Object.entries(values)) {
        if (value !== undefined) this.set(key as SettingKey, value as never);
      }
    });
  }

  /** Every setting with defaults filled in. */
  all(): Settings {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(DEFAULT_SETTINGS) as SettingKey[]) out[key] = this.get(key);
    return out as unknown as Settings;
  }

  /** True when the user has stored a value for the key. */
  isSet(key: SettingKey): boolean {
    return this.db.get('SELECT 1 AS x FROM settings WHERE key = ?', [key]) !== undefined;
  }

  /** Restores one setting, or all of them, to the defaults. */
  reset(key?: SettingKey): void {
    if (key) this.db.run('DELETE FROM settings WHERE key = ?', [key]);
    else this.db.run('DELETE FROM settings');
  }
}
