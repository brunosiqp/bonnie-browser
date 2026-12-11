/**
 * The keyboard shortcuts of a browser window, as data: what each one is, the keys that trigger
 * it, where it applies and the text that describes it. The window looks a key press up here
 * and runs the action of the same id; the menus take their accelerators from here.
 */
import type { MessageKey } from './i18n';

/** A key press as the window receives it, with the platform's command key already resolved. */
export interface ShortcutKey {
  /** Key name; upper and lower case are the same key. */
  key: string;
  /** Ctrl, or Cmd on macOS. */
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

/**
 * Where a shortcut applies. `window` shortcuts act on the tabs of the window they are pressed
 * in and run in every browser window, the window of an agent session included. `personal`
 * shortcuts open a window or a page of the personal profile, the developer tools, printing or
 * settings; they never run in the window of an agent session.
 */
export type ShortcutScope = 'window' | 'personal';

export interface ShortcutEntry {
  readonly id: string;
  /**
   * The keys, written as Electron accelerators. The first one is the one shown in menus.
   * `CmdOrCtrl` is Ctrl, or Cmd on macOS.
   */
  readonly accelerators: readonly string[];
  readonly scope: ShortcutScope;
  /** The text that says what the shortcut does. */
  readonly label: MessageKey;
}

export const SHORTCUTS = [
  { id: 'reload', accelerators: ['F5', 'CmdOrCtrl+R'], scope: 'window', label: 'shortcuts.reload' },
  { id: 'hard-reload', accelerators: ['CmdOrCtrl+Shift+R', 'CmdOrCtrl+F5'], scope: 'window', label: 'shortcuts.hardReload' },
  { id: 'back', accelerators: ['Alt+Left', 'CmdOrCtrl+['], scope: 'window', label: 'shortcuts.back' },
  { id: 'forward', accelerators: ['Alt+Right', 'CmdOrCtrl+]'], scope: 'window', label: 'shortcuts.forward' },
  { id: 'close-tab', accelerators: ['CmdOrCtrl+W', 'CmdOrCtrl+F4'], scope: 'window', label: 'shortcuts.closeTab' },
  { id: 'next-tab', accelerators: ['CmdOrCtrl+Tab', 'CmdOrCtrl+PageDown'], scope: 'window', label: 'shortcuts.nextTab' },
  { id: 'previous-tab', accelerators: ['CmdOrCtrl+Shift+Tab', 'CmdOrCtrl+PageUp'], scope: 'window', label: 'shortcuts.previousTab' },
  {
    id: 'select-tab',
    accelerators: ['CmdOrCtrl+1', 'CmdOrCtrl+2', 'CmdOrCtrl+3', 'CmdOrCtrl+4', 'CmdOrCtrl+5', 'CmdOrCtrl+6', 'CmdOrCtrl+7', 'CmdOrCtrl+8', 'CmdOrCtrl+9'],
    scope: 'window',
    label: 'shortcuts.selectTab',
  },
  { id: 'find', accelerators: ['CmdOrCtrl+F'], scope: 'window', label: 'shortcuts.find' },
  { id: 'zoom-in', accelerators: ['CmdOrCtrl+Plus', 'CmdOrCtrl+='], scope: 'window', label: 'shortcuts.zoomIn' },
  { id: 'zoom-out', accelerators: ['CmdOrCtrl+-'], scope: 'window', label: 'shortcuts.zoomOut' },
  { id: 'zoom-reset', accelerators: ['CmdOrCtrl+0'], scope: 'window', label: 'shortcuts.zoomReset' },
  { id: 'leave-fullscreen', accelerators: ['Esc'], scope: 'window', label: 'shortcuts.leaveFullscreen' },

  { id: 'new-tab', accelerators: ['CmdOrCtrl+T'], scope: 'personal', label: 'shortcuts.newTab' },
  { id: 'new-window', accelerators: ['CmdOrCtrl+N'], scope: 'personal', label: 'shortcuts.newWindow' },
  { id: 'new-private-window', accelerators: ['CmdOrCtrl+Shift+N'], scope: 'personal', label: 'shortcuts.newPrivateWindow' },
  { id: 'reopen-tab', accelerators: ['CmdOrCtrl+Shift+T'], scope: 'personal', label: 'shortcuts.reopenTab' },
  { id: 'focus-address', accelerators: ['CmdOrCtrl+L', 'CmdOrCtrl+K', 'CmdOrCtrl+E', 'Alt+D', 'F6'], scope: 'personal', label: 'shortcuts.focusAddress' },
  { id: 'overview', accelerators: ['CmdOrCtrl+Shift+\\', 'CmdOrCtrl+Shift+|'], scope: 'personal', label: 'shortcuts.overview' },
  { id: 'toggle-sidebar', accelerators: ['CmdOrCtrl+Shift+L', 'CmdOrCtrl+Shift+S'], scope: 'personal', label: 'shortcuts.toggleSidebar' },
  { id: 'toggle-bookmarks-bar', accelerators: ['CmdOrCtrl+Shift+B'], scope: 'personal', label: 'shortcuts.toggleBookmarksBar' },
  { id: 'bookmark', accelerators: ['CmdOrCtrl+D'], scope: 'personal', label: 'shortcuts.bookmark' },
  { id: 'reading-add', accelerators: ['CmdOrCtrl+Shift+D'], scope: 'personal', label: 'shortcuts.readingAdd' },
  { id: 'history', accelerators: ['CmdOrCtrl+H', 'CmdOrCtrl+Y', 'CmdOrCtrl+Shift+Delete'], scope: 'personal', label: 'shortcuts.history' },
  { id: 'bookmarks', accelerators: ['CmdOrCtrl+Shift+O'], scope: 'personal', label: 'shortcuts.bookmarks' },
  { id: 'downloads', accelerators: ['CmdOrCtrl+J'], scope: 'personal', label: 'shortcuts.downloads' },
  { id: 'settings', accelerators: ['CmdOrCtrl+,'], scope: 'personal', label: 'shortcuts.settings' },
  { id: 'print', accelerators: ['CmdOrCtrl+P'], scope: 'personal', label: 'shortcuts.print' },
  { id: 'picture-in-picture', accelerators: ['CmdOrCtrl+Shift+P'], scope: 'personal', label: 'shortcuts.pictureInPicture' },
  { id: 'fullscreen', accelerators: ['F11'], scope: 'personal', label: 'shortcuts.fullscreen' },
  { id: 'developer-tools', accelerators: ['F12', 'CmdOrCtrl+Shift+I'], scope: 'personal', label: 'shortcuts.developerTools' },
] as const satisfies readonly ShortcutEntry[];

export type ShortcutId = (typeof SHORTCUTS)[number]['id'];

/** Names of keys in an accelerator that differ from the name the key has in a key press. */
const KEY_NAMES: Readonly<Record<string, string>> = { left: 'arrowleft', right: 'arrowright', up: 'arrowup', down: 'arrowdown', plus: '+', esc: 'escape', space: ' ' };

export interface Chord {
  /** Lower-case key name, as a key press reports it. */
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

/** Reads an accelerator into the key and modifiers it stands for. */
export function parseAccelerator(accelerator: string): Chord {
  // The plus sign as a key is written `Plus`, so every `+` separates two parts.
  const parts = accelerator.split('+').map((part) => part.toLowerCase());
  const key = parts.pop() ?? '';
  const modifiers = new Set(parts);
  return {
    key: KEY_NAMES[key] ?? key,
    mod: modifiers.has('cmdorctrl') || modifiers.has('commandorcontrol') || modifiers.has('ctrl') || modifiers.has('control'),
    shift: modifiers.has('shift'),
    alt: modifiers.has('alt'),
  };
}

/** One spelling for a key with its modifiers, used to look a key press up. */
export function chordName(chord: Chord): string {
  return `${chord.mod ? 'mod+' : ''}${chord.alt ? 'alt+' : ''}${chord.shift ? 'shift+' : ''}${chord.key}`;
}

const BY_CHORD = new Map<string, ShortcutEntry>();
/** Keys bound without any modifier: the function keys and Esc. */
const BARE_KEYS = new Set<string>();
for (const entry of SHORTCUTS) {
  for (const accelerator of entry.accelerators) {
    const chord = parseAccelerator(accelerator);
    BY_CHORD.set(chordName(chord), entry);
    if (!chord.mod && !chord.shift && !chord.alt) BARE_KEYS.add(chord.key);
  }
}

/**
 * The chord a key press is looked up as. The modifiers that do not tell two shortcuts apart
 * are left out, the way the window has always read the keyboard:
 * - a key bound on its own (F5, F6, F11, F12, Esc) acts whatever else is held, except that
 *   the command key picks the binding made for it when there is one (Ctrl+F5);
 * - with Alt and without the command key, Shift is not looked at;
 * - with the command key, Alt is not looked at and Shift selects another set of bindings.
 */
export function chordOf(input: ShortcutKey): string | null {
  const key = input.key.toLowerCase();
  if (BARE_KEYS.has(key)) {
    const withMod = chordName({ key, mod: true, shift: false, alt: false });
    return input.mod && BY_CHORD.has(withMod) ? withMod : key;
  }
  if (input.alt && !input.mod) return chordName({ key, mod: false, shift: false, alt: true });
  if (!input.mod) return null;
  return chordName({ key, mod: true, shift: input.shift, alt: false });
}

/** The shortcut a key press stands for, with the key that was pressed, or null. */
export function matchShortcut(input: ShortcutKey): { id: ShortcutId; key: string; scope: ShortcutScope } | null {
  const chord = chordOf(input);
  const entry = chord === null ? undefined : BY_CHORD.get(chord);
  return entry ? { id: entry.id as ShortcutId, key: input.key.toLowerCase(), scope: entry.scope } : null;
}

export function shortcut(id: ShortcutId): ShortcutEntry {
  return SHORTCUTS.find((entry) => entry.id === id)!;
}

/** The accelerator a menu shows next to the item of a shortcut. */
export function menuAccelerator(id: ShortcutId): string {
  return shortcut(id).accelerators[0]!;
}

/** The chords of every shortcut of a scope, for the rules that are stated per scope. */
export function chordsOf(scope: ShortcutScope): Chord[] {
  return SHORTCUTS.filter((entry) => entry.scope === scope).flatMap((entry) => entry.accelerators.map(parseAccelerator));
}
