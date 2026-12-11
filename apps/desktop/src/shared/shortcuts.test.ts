import { describe, expect, test } from 'vitest';
import { agentShortcutAllowed, type ShortcutKey } from './shortcuts';

const press = (key: string, modifiers: Partial<Omit<ShortcutKey, 'key'>> = {}): ShortcutKey => ({ key, mod: false, shift: false, alt: false, ...modifiers });

describe('shortcuts in the window of an agent session', () => {
  test('the ones that act on its own tabs run', () => {
    for (const input of [
      press('f5'),
      press('escape'),
      press('f5', { mod: true }),
      press('r', { mod: true }),
      press('R', { mod: true, shift: true }),
      press('w', { mod: true }),
      press('f4', { mod: true }),
      press('f', { mod: true }),
      press('tab', { mod: true }),
      press('tab', { mod: true, shift: true }),
      press('pagedown', { mod: true }),
      press('pageup', { mod: true }),
      press('=', { mod: true }),
      press('+', { mod: true }),
      press('-', { mod: true }),
      press('0', { mod: true }),
      press('3', { mod: true }),
      press('[', { mod: true }),
      press('arrowleft', { alt: true }),
      press('arrowright', { alt: true }),
    ]) {
      expect(agentShortcutAllowed(input), JSON.stringify(input)).toBe(true);
    }
  });

  test('nothing that leaves the session, opens tools or prints does', () => {
    for (const input of [
      press('n', { mod: true }),
      press('n', { mod: true, shift: true }),
      press('t', { mod: true }),
      press('t', { mod: true, shift: true }),
      press('f12'),
      press('i', { mod: true, shift: true }),
      press('p', { mod: true }),
      press('p', { mod: true, shift: true }),
      press(',', { mod: true }),
      press('h', { mod: true }),
      press('y', { mod: true }),
      press('j', { mod: true }),
      press('d', { mod: true }),
      press('d', { mod: true, shift: true }),
      press('o', { mod: true, shift: true }),
      press('b', { mod: true, shift: true }),
      press('delete', { mod: true, shift: true }),
      press('l', { mod: true }),
      press('f6'),
      press('f11'),
      press('d', { alt: true }),
      press('r', { mod: true, alt: true }),
      press('a'),
      press('unknown', { mod: true }),
    ]) {
      expect(agentShortcutAllowed(input), JSON.stringify(input)).toBe(false);
    }
  });
});
