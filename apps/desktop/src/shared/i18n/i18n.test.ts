import { afterEach, describe, expect, test } from 'vitest';
import { CATALOGS, DEFAULT_LOCALE, LOCALES, formatList, getLocale, languageOverride, localeForSystem, resolveLocale, setLocale, setLocaleSource, t, translate, type MessageKey } from './index';
import { areas as sourceAreas } from './en-US';
import { areas as portugueseAreas } from './pt-BR';
import type { Message } from './message';

const SOURCE = CATALOGS['en-US'];
const KEYS = Object.keys(SOURCE) as MessageKey[];

const placeholders = (text: string): string[] => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!))].sort();
const forms = (message: Message): string[] => (typeof message === 'string' ? [message] : Object.values(message));

afterEach(() => setLocale(DEFAULT_LOCALE));

describe('the catalogs', () => {
  test('every locale has exactly the keys of en-US', () => {
    for (const locale of LOCALES) expect(Object.keys(CATALOGS[locale]).sort(), locale).toEqual([...KEYS].sort());
  });

  test('a key lives in the file of its area, in every locale', () => {
    for (const areas of [sourceAreas, portugueseAreas]) {
      for (const [area, catalog] of Object.entries(areas)) {
        for (const key of Object.keys(catalog)) expect(key.startsWith(`${area}.`), key).toBe(true);
      }
    }
    // No key is defined twice across the files of a locale.
    for (const areas of [sourceAreas, portugueseAreas]) {
      expect(Object.values(areas).reduce((count, catalog) => count + Object.keys(catalog).length, 0)).toBe(KEYS.length);
    }
  });

  test('a text is plural in every locale or in none, and no text is empty', () => {
    for (const locale of LOCALES) {
      for (const key of KEYS) {
        const message = CATALOGS[locale][key];
        expect(typeof message, `${locale} ${key}`).toBe(typeof SOURCE[key]);
        for (const form of forms(message)) expect(form.trim(), `${locale} ${key}`).not.toBe('');
        if (typeof message !== 'string') expect(message.other, `${locale} ${key}`).toBeTruthy();
      }
    }
  });

  test('every locale uses the placeholders of en-US', () => {
    for (const locale of LOCALES) {
      for (const key of KEYS) {
        const wanted = placeholders(forms(SOURCE[key]).join(' '));
        for (const form of forms(CATALOGS[locale][key])) {
          // A plural form may leave the number out ("one item"), but never names another placeholder.
          for (const name of placeholders(form)) expect(wanted, `${locale} ${key}`).toContain(name);
        }
        expect(placeholders(forms(CATALOGS[locale][key]).join(' ')), `${locale} ${key}`).toEqual(wanted);
      }
    }
  });

  test('pt-BR is a translation, not a copy', () => {
    const same = KEYS.filter((key) => JSON.stringify(CATALOGS['pt-BR'][key]) === JSON.stringify(SOURCE[key]));
    // Brand names, protocol terms and words the two languages share.
    expect(same.length).toBeLessThan(KEYS.length * 0.05);
  });
});

describe('texts', () => {
  test('placeholders take their parameters; one without a parameter stays', () => {
    expect(translate('en-US', 'menus.page.searchFor', { text: 'bonnie' })).toBe('Search for “bonnie”');
    expect(translate('pt-BR', 'menus.page.searchFor', { text: 'bonnie' })).toBe('Pesquisar “bonnie”');
    expect(translate('en-US', 'menus.page.searchFor')).toBe('Search for “{text}”');
    // A value is put in as it is, also when it looks like a placeholder.
    expect(translate('en-US', 'userProfiles.created', { name: '{name}' })).toBe('Created {name}.');
  });

  test('plural forms follow the rules of the locale', () => {
    expect(translate('en-US', 'bookmarks.items', { count: 0 })).toBe('0 items');
    expect(translate('en-US', 'bookmarks.items', { count: 1 })).toBe('1 item');
    expect(translate('en-US', 'bookmarks.items', { count: 2 })).toBe('2 items');
    expect(translate('pt-BR', 'bookmarks.items', { count: 1 })).toBe('1 item');
    expect(translate('pt-BR', 'bookmarks.items', { count: 2 })).toBe('2 itens');
    // Portuguese has a category of its own for millions; a text that does not spell it out uses `other`.
    expect(new Intl.PluralRules('pt-BR').select(1_000_000)).toBe('many');
    expect(translate('pt-BR', 'passwords.imported', { count: 1_000_000 })).toBe('1.000.000 senhas importadas.');
    expect(translate('pt-BR', 'passwords.imported', { count: 1 })).toBe('1 senha importada.');
    // Without a count the text is the one for zero.
    expect(translate('en-US', 'bookmarks.items')).toBe('{count} items');
  });

  test('numbers and lists are written the way of the locale', () => {
    expect(translate('en-US', 'passwords.imported', { count: 1234 })).toBe('Imported 1,234 passwords.');
    expect(translate('pt-BR', 'passwords.imported', { count: 1234 })).toBe('1.234 senhas importadas.');
    expect(formatList(['a', 'b'], 'en-US')).toBe('a and b');
    expect(formatList(['a', 'b'], 'pt-BR')).toBe('a e b');
    expect(formatList(['a'], 'pt-BR')).toBe('a');
  });

  test('t follows the locale in effect, set once or read from a source', () => {
    expect(getLocale()).toBe('en-US');
    expect(t('settings.title')).toBe('Settings');
    setLocale('pt-BR');
    expect(t('settings.title')).toBe('Ajustes');
    let setting: 'en-US' | 'pt-BR' = 'en-US';
    setLocaleSource(() => setting);
    expect(t('settings.title')).toBe('Settings');
    setting = 'pt-BR';
    expect(t('settings.title')).toBe('Ajustes');
  });
});

describe('the locale in effect', () => {
  test('any Portuguese of the system gives pt-BR, everything else en-US', () => {
    expect(localeForSystem(['pt-BR', 'en-US'])).toBe('pt-BR');
    expect(localeForSystem(['pt-PT'])).toBe('pt-BR');
    expect(localeForSystem(['pt'])).toBe('pt-BR');
    expect(localeForSystem(['PT_br'])).toBe('pt-BR');
    expect(localeForSystem(['en-GB', 'pt-BR'])).toBe('en-US');
    expect(localeForSystem(['es-ES'])).toBe('en-US');
    expect(localeForSystem(['ptx-XX'])).toBe('en-US');
    expect(localeForSystem([])).toBe('en-US');
    expect(localeForSystem(['', 'pt-BR'])).toBe('pt-BR');
  });

  test('the setting wins over the system; an unreadable setting follows the system', () => {
    expect(resolveLocale('system', ['pt-BR'])).toBe('pt-BR');
    expect(resolveLocale('system', ['de-DE'])).toBe('en-US');
    expect(resolveLocale('en-US', ['pt-BR'])).toBe('en-US');
    expect(resolveLocale('pt-BR', ['en-US'])).toBe('pt-BR');
    for (const unreadable of [undefined, null, '', 'fr-FR', 7, {}]) expect(resolveLocale(unreadable, ['pt-BR'])).toBe('pt-BR');
    expect(resolveLocale('en-US', ['en-US'], 'pt-BR')).toBe('pt-BR');
  });

  test('BONNIE_LANG is honoured on a test profile only, and only for a language of the interface', () => {
    expect(languageOverride(undefined, true)).toEqual({ locale: null, ignored: false });
    expect(languageOverride('', true)).toEqual({ locale: null, ignored: false });
    expect(languageOverride('pt-BR', true)).toEqual({ locale: 'pt-BR', ignored: false });
    expect(languageOverride(' en-US ', true)).toEqual({ locale: 'en-US', ignored: false });
    expect(languageOverride('pt-BR', false)).toEqual({ locale: null, ignored: 'profile' });
    expect(languageOverride('pt', true)).toEqual({ locale: null, ignored: 'value' });
    expect(languageOverride('system', true)).toEqual({ locale: null, ignored: 'value' });
  });
});
