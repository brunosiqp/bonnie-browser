import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, test } from 'vitest';
import { CATALOGS, type MessageKey } from '../shared/i18n';

/** The keys the source of the app asks for, checked against the catalog in both directions. */

const SOURCE = CATALOGS['en-US'];
const KEYS = Object.keys(SOURCE) as MessageKey[];
const SRC = join(__dirname, '..');
const I18N_DIR = join(SRC, 'shared', 'i18n');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === I18N_DIR ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * The names of the page bridge look like keys (`history.clear`). They are the first argument
 * of `call` and `useData` and the names of the handlers, and are left out before looking for keys.
 */
function withoutBridgeNames(text: string): string {
  return text.replace(/\b(?:call|useData)(?:<[^()]*>)?\(\s*'[^']+'/g, '').replace(/'[\w.-]+':\s/g, '');
}

/** A literal that has the shape of a key: words joined by dots. */
const DOTTED = /'([A-Za-z]+(?:\.[A-Za-z0-9]+)+)'/g;
/** The first argument of `t`, `tRich` and the like; `translate` takes the locale first. */
const ASKED = [/\b(?:t|tRich|say)\(\s*([^,)]*)/g, /\btranslate\(\s*[^,]+,\s*([^,)]*)/g];

const dotted = (text: string): string[] => [...text.matchAll(DOTTED)].map((match) => match[1]!);
const asked = (text: string): string[] => ASKED.flatMap((pattern) => [...text.matchAll(pattern)].flatMap((call) => dotted(call[1]!)));

describe('the keys used by the code', () => {
  const files = sourceFiles(SRC).map((file) => ({ name: relative(SRC, file).split(sep).join('/'), text: readFileSync(file, 'utf8') }));

  test('the scan reads the source tree, without the catalogs', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files.some((file) => file.name === 'main/window-menus.ts')).toBe(true);
    expect(files.some((file) => file.name === 'renderer/src/pages/Settings.tsx')).toBe(true);
    expect(files.some((file) => file.name.startsWith('shared/i18n/'))).toBe(false);
  });

  test('every key asked for with a literal exists', () => {
    const missing = files.flatMap((file) => asked(file.text).filter((key) => !Object.hasOwn(SOURCE, key)).map((key) => `${file.name}: ${key}`));
    expect(missing).toEqual([]);
  });

  test('every key of the catalog is used somewhere', () => {
    const used = new Set(files.flatMap((file) => dotted(withoutBridgeNames(file.text))));
    expect(KEYS.filter((key) => !used.has(key))).toEqual([]);
  });

  test('the scan tells keys from bridge names and reads both sides of a choice', () => {
    expect(dotted(withoutBridgeNames("call<string>('history.clear'); useData<X[]>('history.list'); const h = { 'history.remove': () => 1 }; t('history.title')"))).toEqual(['history.title']);
    expect(asked("t(open ? 'menus.tab.unpin' : 'menus.tab.pin', { a: 1 })")).toEqual(['menus.tab.unpin', 'menus.tab.pin']);
    expect(asked("translate(locale, 'passwords.vault.reset')")).toEqual(['passwords.vault.reset']);
    expect(asked("t('no.such.key')").filter((key) => !Object.hasOwn(SOURCE, key))).toEqual(['no.such.key']);
  });
});
