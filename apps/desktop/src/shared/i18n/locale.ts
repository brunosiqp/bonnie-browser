/** Which interface language the app runs in. Needs no Electron API. */

export const LOCALES = ['en-US', 'pt-BR'] as const;
export type Locale = (typeof LOCALES)[number];

/** The `language` app setting: follow the system, or one of the interface languages. */
export type LanguageSetting = 'system' | Locale;

export const DEFAULT_LOCALE: Locale = 'en-US';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

export function isLanguageSetting(value: unknown): value is LanguageSetting {
  return value === 'system' || isLocale(value);
}

/**
 * The interface language for the languages the system prefers, most preferred first: any
 * Portuguese gives pt-BR, everything else en-US. Only the first entry decides, as it is the
 * language the person reads the system in.
 */
export function localeForSystem(systemLanguages: readonly string[]): Locale {
  const first = systemLanguages.find((tag) => typeof tag === 'string' && tag.trim() !== '');
  return first && /^pt([-_]|$)/i.test(first.trim()) ? 'pt-BR' : DEFAULT_LOCALE;
}

/**
 * The interface language in effect. An override (see `languageOverride`) wins over the
 * setting; a setting that is missing or unreadable follows the system.
 */
export function resolveLocale(setting: unknown, systemLanguages: readonly string[], override: Locale | null = null): Locale {
  if (override) return override;
  return isLocale(setting) ? setting : localeForSystem(systemLanguages);
}

/**
 * The interface language a run takes from its environment (`BONNIE_LANG`), which is how the
 * translations are tested. It is honoured only on a profile directory given explicitly that
 * lies outside the data directory of the person, the same condition as for the update feed
 * taken from the environment. Otherwise it is ignored and the setting decides.
 */
export function languageOverride(value: string | undefined, testProfile: boolean): { locale: Locale | null; ignored: false | 'profile' | 'value' } {
  if (!value) return { locale: null, ignored: false };
  if (!testProfile) return { locale: null, ignored: 'profile' };
  const wanted = value.trim();
  if (isLocale(wanted)) return { locale: wanted, ignored: false };
  return { locale: null, ignored: 'value' };
}
