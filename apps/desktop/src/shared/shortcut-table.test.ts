import { describe, expect, test } from 'vitest';
import { CATALOGS } from './i18n';
import { SHORTCUTS, chordName, chordOf, chordsOf, matchShortcut, menuAccelerator, parseAccelerator, type ShortcutId, type ShortcutKey } from './shortcut-table';
import { agentShortcutAllowed } from './shortcuts';

const press = (key: string, modifiers: Partial<Omit<ShortcutKey, 'key'>> = {}): ShortcutKey => ({ key, mod: false, shift: false, alt: false, ...modifiers });
const idOf = (input: ShortcutKey): ShortcutId | null => matchShortcut(input)?.id ?? null;
/** The key press an accelerator stands for. */
const pressOf = (accelerator: string): ShortcutKey => parseAccelerator(accelerator);

describe('the shortcut table', () => {
  test('ids are unique and every shortcut has keys and a text in every language', () => {
    expect(new Set(SHORTCUTS.map((entry) => entry.id)).size).toBe(SHORTCUTS.length);
    for (const entry of SHORTCUTS) {
      expect(entry.accelerators.length, entry.id).toBeGreaterThan(0);
      for (const catalog of Object.values(CATALOGS)) expect(typeof catalog[entry.label], entry.label).toBe('string');
    }
  });

  test('no key is bound twice in a scope, nor in a window that has both scopes', () => {
    for (const scope of ['window', 'personal'] as const) {
      const names = chordsOf(scope).map(chordName);
      expect(names.filter((name, index) => names.indexOf(name) !== index), scope).toEqual([]);
    }
    // A personal window runs the shortcuts of both scopes.
    const all = [...chordsOf('window'), ...chordsOf('personal')].map(chordName);
    expect(all.filter((name, index) => all.indexOf(name) !== index)).toEqual([]);
  });

  test('every accelerator of the table is reached by its own key press', () => {
    for (const entry of SHORTCUTS) {
      for (const accelerator of entry.accelerators) {
        expect(chordOf(pressOf(accelerator)), accelerator).toBe(chordName(parseAccelerator(accelerator)));
        expect(idOf(pressOf(accelerator)), accelerator).toBe(entry.id);
      }
    }
  });

  test('accelerators are read into the key a key press reports', () => {
    expect(parseAccelerator('CmdOrCtrl+Shift+N')).toEqual({ key: 'n', mod: true, shift: true, alt: false });
    expect(parseAccelerator('Alt+Left')).toEqual({ key: 'arrowleft', mod: false, shift: false, alt: true });
    expect(parseAccelerator('CmdOrCtrl+Plus')).toEqual({ key: '+', mod: true, shift: false, alt: false });
    expect(parseAccelerator('CmdOrCtrl+-')).toEqual({ key: '-', mod: true, shift: false, alt: false });
    expect(parseAccelerator('Esc')).toEqual({ key: 'escape', mod: false, shift: false, alt: false });
    expect(parseAccelerator('F12')).toEqual({ key: 'f12', mod: false, shift: false, alt: false });
  });

  test('menus show the first accelerator of a shortcut', () => {
    expect(menuAccelerator('new-tab')).toBe('CmdOrCtrl+T');
    expect(menuAccelerator('new-private-window')).toBe('CmdOrCtrl+Shift+N');
    expect(menuAccelerator('history')).toBe('CmdOrCtrl+H');
    expect(menuAccelerator('bookmarks')).toBe('CmdOrCtrl+Shift+O');
    expect(menuAccelerator('zoom-in')).toBe('CmdOrCtrl+Plus');
    expect(menuAccelerator('zoom-out')).toBe('CmdOrCtrl+-');
    expect(menuAccelerator('zoom-reset')).toBe('CmdOrCtrl+0');
    expect(menuAccelerator('developer-tools')).toBe('F12');
    expect(menuAccelerator('settings')).toBe('CmdOrCtrl+,');
  });
});

describe('a key press', () => {
  test('finds the shortcut it has always meant', () => {
    const cases: [ShortcutKey, ShortcutId | null][] = [
      [press('F5'), 'reload'],
      [press('f5', { mod: true }), 'hard-reload'],
      [press('f12'), 'developer-tools'],
      [press('f11'), 'fullscreen'],
      [press('f6'), 'focus-address'],
      [press('Escape'), 'leave-fullscreen'],
      [press('ArrowLeft', { alt: true }), 'back'],
      [press('ArrowRight', { alt: true }), 'forward'],
      [press('d', { alt: true }), 'focus-address'],
      [press('T', { mod: true, shift: true }), 'reopen-tab'],
      [press('N', { mod: true, shift: true }), 'new-private-window'],
      [press('Tab', { mod: true, shift: true }), 'previous-tab'],
      [press('R', { mod: true, shift: true }), 'hard-reload'],
      [press('I', { mod: true, shift: true }), 'developer-tools'],
      [press('L', { mod: true, shift: true }), 'toggle-sidebar'],
      [press('S', { mod: true, shift: true }), 'toggle-sidebar'],
      [press('B', { mod: true, shift: true }), 'toggle-bookmarks-bar'],
      [press('O', { mod: true, shift: true }), 'bookmarks'],
      [press('\\', { mod: true, shift: true }), 'overview'],
      [press('|', { mod: true, shift: true }), 'overview'],
      [press('Delete', { mod: true, shift: true }), 'history'],
      [press('D', { mod: true, shift: true }), 'reading-add'],
      [press('P', { mod: true, shift: true }), 'picture-in-picture'],
      [press('t', { mod: true }), 'new-tab'],
      [press('n', { mod: true }), 'new-window'],
      [press('w', { mod: true }), 'close-tab'],
      [press('F4', { mod: true }), 'close-tab'],
      [press('l', { mod: true }), 'focus-address'],
      [press('k', { mod: true }), 'focus-address'],
      [press('e', { mod: true }), 'focus-address'],
      [press('r', { mod: true }), 'reload'],
      [press('f', { mod: true }), 'find'],
      [press('d', { mod: true }), 'bookmark'],
      [press('h', { mod: true }), 'history'],
      [press('y', { mod: true }), 'history'],
      [press('j', { mod: true }), 'downloads'],
      [press(',', { mod: true }), 'settings'],
      [press('p', { mod: true }), 'print'],
      [press('Tab', { mod: true }), 'next-tab'],
      [press('PageDown', { mod: true }), 'next-tab'],
      [press('PageUp', { mod: true }), 'previous-tab'],
      [press('=', { mod: true }), 'zoom-in'],
      [press('+', { mod: true }), 'zoom-in'],
      [press('-', { mod: true }), 'zoom-out'],
      [press('0', { mod: true }), 'zoom-reset'],
      [press('[', { mod: true }), 'back'],
      [press(']', { mod: true }), 'forward'],
      [press('1', { mod: true }), 'select-tab'],
      [press('9', { mod: true }), 'select-tab'],
      // Nothing is bound to these.
      [press('a'), null],
      [press('t'), null],
      [press('t', { alt: true }), null],
      [press('F4', { alt: true }), null],
      [press('w', { mod: true, shift: true }), null],
      [press('+', { mod: true, shift: true }), null],
      [press('1', { mod: true, shift: true }), null],
      [press('z', { mod: true }), null],
      [press('F4'), null],
    ];
    for (const [input, id] of cases) expect(idOf(input), JSON.stringify(input)).toBe(id);
  });

  test('modifiers that tell no two shortcuts apart are not looked at', () => {
    // A key bound on its own acts whatever else is held.
    expect(idOf(press('f5', { shift: true }))).toBe('reload');
    expect(idOf(press('f5', { alt: true }))).toBe('reload');
    expect(idOf(press('f5', { mod: true, shift: true }))).toBe('hard-reload');
    expect(idOf(press('f12', { mod: true }))).toBe('developer-tools');
    expect(idOf(press('f11', { shift: true }))).toBe('fullscreen');
    expect(idOf(press('escape', { shift: true }))).toBe('leave-fullscreen');
    // With Alt, Shift is not looked at; with the command key, Alt is not.
    expect(idOf(press('arrowleft', { alt: true, shift: true }))).toBe('back');
    expect(idOf(press('t', { mod: true, alt: true }))).toBe('new-tab');
    expect(idOf(press('t', { mod: true, alt: true, shift: true }))).toBe('reopen-tab');
  });

  test('carries the key that was pressed, for the shortcuts that depend on it', () => {
    expect(matchShortcut(press('7', { mod: true }))).toEqual({ id: 'select-tab', key: '7', scope: 'window' });
    expect(matchShortcut(press('T', { mod: true }))).toEqual({ id: 'new-tab', key: 't', scope: 'personal' });
  });
});

describe('the window of an agent session', () => {
  test('runs exactly the shortcuts of the window scope', () => {
    for (const entry of SHORTCUTS) {
      for (const accelerator of entry.accelerators) {
        expect(agentShortcutAllowed(pressOf(accelerator)), accelerator).toBe(entry.scope === 'window');
      }
    }
  });

  test('the window scope is what acts on the tabs of the window', () => {
    expect(SHORTCUTS.filter((entry) => entry.scope === 'window').map((entry) => entry.id).sort()).toEqual(
      ['back', 'close-tab', 'find', 'forward', 'hard-reload', 'leave-fullscreen', 'next-tab', 'previous-tab', 'reload', 'select-tab', 'zoom-in', 'zoom-out', 'zoom-reset'].sort(),
    );
  });
});
