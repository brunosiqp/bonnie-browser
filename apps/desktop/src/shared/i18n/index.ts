/**
 * Interface texts in the languages of the app. en-US is the source of the keys; every other
 * locale must provide exactly the same ones, which the compiler checks.
 *
 * The same module runs in the main process, in the browser chrome and in the internal pages.
 * Each of them says which locale is in effect (`setLocale` or `setLocaleSource`); until then
 * texts come out in en-US.
 */
import { enUS } from './en-US';
import { DEFAULT_LOCALE, type Locale } from './locale';
import type { Message, MessageParams } from './message';
import { ptBR } from './pt-BR';

export { DEFAULT_LOCALE, LOCALES, isLanguageSetting, isLocale, languageOverride, localeForSystem, resolveLocale } from './locale';
export type { LanguageSetting, Locale } from './locale';
export type { Message, MessageParams, PluralMessage } from './message';

export type MessageKey = keyof typeof enUS;

export const CATALOGS: Readonly<Record<Locale, Readonly<Record<MessageKey, Message>>>> = { 'en-US': enUS, 'pt-BR': ptBR };

let fixed: Locale = DEFAULT_LOCALE;
let source: () => Locale = () => fixed;

/** Sets the locale of this process or page. */
export function setLocale(locale: Locale): void {
  fixed = locale;
  source = () => fixed;
}

/**
 * Has the locale read from `read` every time a text is asked for, so that a change of the
 * setting it is derived from takes effect at once.
 */
export function setLocaleSource(read: () => Locale): void {
  source = read;
}

export function getLocale(): Locale {
  return source();
}

const pluralRules = new Map<Locale, Intl.PluralRules>();
const numberFormats = new Map<Locale, Intl.NumberFormat>();

function rulesFor(locale: Locale): Intl.PluralRules {
  let rules = pluralRules.get(locale);
  if (!rules) pluralRules.set(locale, (rules = new Intl.PluralRules(locale)));
  return rules;
}

/** A number the way the locale writes it. */
export function formatNumber(value: number, locale: Locale = getLocale()): string {
  let format = numberFormats.get(locale);
  if (!format) numberFormats.set(locale, (format = new Intl.NumberFormat(locale)));
  return format.format(value);
}

/** A list the way the locale joins it: "a and b", "a, b and c". */
export function formatList(items: readonly string[], locale: Locale = getLocale()): string {
  return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(items);
}

/**
 * A text in a given locale. `{name}` is replaced by the parameter of that name, numbers
 * written the way the locale writes them; a placeholder without a parameter is left as it is.
 * A text with plural forms picks its form from the `count` parameter.
 */
export function translate(locale: Locale, key: MessageKey, params: MessageParams = {}): string {
  const message: Message = CATALOGS[locale][key] ?? CATALOGS[DEFAULT_LOCALE][key];
  let text: string;
  if (typeof message === 'string') text = message;
  else {
    const count = Number(params['count'] ?? 0);
    text = message[rulesFor(locale).select(Number.isFinite(count) ? count : 0)] ?? message.other;
  }
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) => {
    const value = params[name];
    if (value === undefined) return placeholder;
    return typeof value === 'number' ? formatNumber(value, locale) : value;
  });
}

/** A text in the locale in effect. */
export function t(key: MessageKey, params?: MessageParams): string {
  return translate(getLocale(), key, params);
}
