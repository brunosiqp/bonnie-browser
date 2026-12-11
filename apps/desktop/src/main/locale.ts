import { app, ipcMain } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLocale, isLanguageSetting, isLocale, languageOverride, resolveLocale, setLocaleSource, type Locale } from '../shared/i18n';
import { onTestProfile } from './profile-location';

/** The `language` setting as stored in the data directory, read without the rest of the app. */
export function storedLanguage(userData: string): unknown {
  try {
    return (JSON.parse(readFileSync(join(userData, 'ui-settings.json'), 'utf8')) as { language?: unknown }).language;
  } catch {
    return undefined;
  }
}

function environmentLanguage(): ReturnType<typeof languageOverride> {
  return languageOverride(process.env['BONNIE_LANG'], onTestProfile());
}

/**
 * Starts Chromium in the language chosen in Settings, so that the texts it draws itself match
 * the interface. Must run before the app is ready; a later change of the setting reaches
 * those texts on the next start. With the setting on "system" Chromium follows the system.
 */
export function applyChromiumLanguage(): void {
  const stored = storedLanguage(app.getPath('userData'));
  const chosen = environmentLanguage().locale ?? (isLocale(stored) ? stored : null);
  if (chosen) app.commandLine.appendSwitch('lang', chosen);
}

/** A patch of the app settings without a `language` that is not one of the choices. */
export function withValidLanguage<T extends { language?: unknown }>(patch: T): T {
  if (patch === null || typeof patch !== 'object' || !('language' in patch) || isLanguageSetting(patch.language)) return patch;
  const { language: _dropped, ...rest } = patch;
  return rest as T;
}

let systemLanguages: readonly string[] | null = null;

/**
 * Makes the interface language follow `setting`, read again every time a text is asked for.
 * Must run once the app is ready. Returns a line for the log when `BONNIE_LANG` was ignored.
 */
export function followLanguageSetting(setting: () => unknown): string | null {
  if (systemLanguages === null) {
    systemLanguages = app.getPreferredSystemLanguages();
    // The preload scripts of the browser chrome and of the internal pages ask for the language
    // before the first text is drawn. The answer is the same for any sender and says nothing else.
    ipcMain.on('bonnie:locale', (event) => {
      event.returnValue = getLocale();
    });
  }
  const system = systemLanguages;
  const override = environmentLanguage();
  const forced: Locale | null = override.locale;
  setLocaleSource(() => resolveLocale(setting(), system, forced));
  if (override.ignored === 'profile') return 'language: BONNIE_LANG is ignored on this profile';
  if (override.ignored === 'value') return 'language: BONNIE_LANG is ignored because it is not a language of the interface';
  return null;
}
