import { describe, expect, test } from 'vitest';
import { osFor } from '../index';

describe.each(['win32', 'linux', 'darwin'] as const)('shortcut modifier on %s', (platform) => {
  const { shortcutModifier } = osFor(platform);

  test('Control makes a shortcut, the system key alone does not', () => {
    expect(shortcutModifier.primary).toBe('control');
    expect(shortcutModifier.isPrimaryDown({ control: true, meta: false })).toBe(true);
    expect(shortcutModifier.isPrimaryDown({ control: false, meta: true })).toBe(false);
    expect(shortcutModifier.isPrimaryDown({ control: false, meta: false })).toBe(false);
  });
});
