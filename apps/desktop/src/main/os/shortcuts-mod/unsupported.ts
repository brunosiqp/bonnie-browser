import type { ShortcutModifier } from './types';

/** No convention of the system is known; Control is the key every keyboard has. */
export const shortcutModifier: ShortcutModifier = {
  primary: 'control',
  isPrimaryDown: (input) => input.control,
};
