import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLanguageSetting, type LanguageSetting } from '../shared/i18n';
import { writeJsonAtomic } from './user-profiles/atomic-file';
import { appSettingsFile } from './user-profiles/layout';

/**
 * Settings of the app as a whole, the same whichever user profile a window belongs to: the
 * language of the interface and the switches of the agent platform. Kept in
 * `app-settings.json` in the data directory.
 */
export class AppSettings {
  private constructor(
    private readonly file: string,
    private values: Record<string, unknown>,
  ) {}

  static load(userData: string): AppSettings {
    return new AppSettings(appSettingsFile(userData), readAppSettings(userData));
  }

  get language(): LanguageSetting {
    const value = this.values['language'];
    return isLanguageSetting(value) ? value : 'system';
  }

  setLanguage(value: LanguageSetting): void {
    this.set('language', value);
  }

  /** A value of the given key when it has the type of the fallback, the fallback otherwise. */
  get<T>(key: string, fallback: T): T {
    const value = this.values[key];
    return value === undefined || typeof value !== typeof fallback ? fallback : (value as T);
  }

  set(key: string, value: unknown): void {
    this.values = { ...this.values, version: 1, [key]: value };
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, this.values);
  }
}

/** The stored settings as they are on disk, read without the rest of the app. */
export function readAppSettings(userData: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(appSettingsFile(userData), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
