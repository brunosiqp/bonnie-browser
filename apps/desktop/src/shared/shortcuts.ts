import { chordsOf, type ShortcutKey } from './shortcut-table';

export type { ShortcutKey } from './shortcut-table';

// The shortcuts of the `window` scope, by the modifiers they are pressed with.
const WINDOW_CHORDS = chordsOf('window');
const keysWith = (mod: boolean, shift: boolean, alt: boolean): Set<string> =>
  new Set(WINDOW_CHORDS.filter((chord) => chord.mod === mod && chord.shift === shift && chord.alt === alt).map((chord) => chord.key));

const AGENT_PLAIN = keysWith(false, false, false);
const AGENT_ALT = keysWith(false, false, true);
const AGENT_MOD = keysWith(true, false, false);
const AGENT_MOD_SHIFT = keysWith(true, true, false);

/**
 * Whether a keyboard shortcut runs in the window of an agent session. Only shortcuts that act
 * on the tabs of that window do (the `window` scope of the shortcut table): close, reload,
 * back and forward, switch tab, zoom, find, and leaving full screen. Nothing that opens a
 * window or a page of the personal profile, the developer tools, printing or settings.
 */
export function agentShortcutAllowed(input: ShortcutKey): boolean {
  const key = input.key.toLowerCase();
  if (!input.mod) {
    if (input.alt) return !input.shift && AGENT_ALT.has(key);
    return AGENT_PLAIN.has(key);
  }
  if (input.alt) return false;
  if (input.shift) return AGENT_MOD_SHIFT.has(key);
  return AGENT_MOD.has(key);
}
