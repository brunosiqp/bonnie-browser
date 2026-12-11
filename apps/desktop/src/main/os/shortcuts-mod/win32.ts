import type { ShortcutModifier } from './types';

export const shortcutModifier: ShortcutModifier = {
  primary: 'control',
  isPrimaryDown: (input) => input.control,
};
