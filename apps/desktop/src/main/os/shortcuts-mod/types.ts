/** The modifier keys of a key event that matter here. */
export interface ModifierState {
  control: boolean;
  meta: boolean;
}

export interface ShortcutModifier {
  /** The key that, held with a letter, makes a shortcut of the browser on this system. */
  readonly primary: 'control' | 'meta';
  /** Whether that key is down in a key event. */
  isPrimaryDown(input: ModifierState): boolean;
}
