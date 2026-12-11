/** A key press as the window receives it, with the platform's command key already resolved. */
export interface ShortcutKey {
  /** Lower-case key name. */
  key: string;
  /** Ctrl, or Cmd on macOS. */
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

const AGENT_PLAIN = new Set(['f5', 'escape']);
const AGENT_ALT = new Set(['arrowleft', 'arrowright']);
const AGENT_MOD = new Set(['f5', 'r', 'w', 'f4', 'f', 'tab', 'pagedown', 'pageup', '=', '+', '-', '0', '[', ']']);
const AGENT_MOD_SHIFT = new Set(['r', 'tab']);

/**
 * Whether a keyboard shortcut runs in the window of an agent session. Only shortcuts that act
 * on the tabs of that window do: close, reload, back and forward, switch tab, zoom, find, and
 * leaving full screen. Nothing that opens a window or a page of the personal profile, the
 * developer tools, printing or settings.
 */
export function agentShortcutAllowed(input: ShortcutKey): boolean {
  const key = input.key.toLowerCase();
  if (!input.mod) {
    if (input.alt) return !input.shift && AGENT_ALT.has(key);
    return AGENT_PLAIN.has(key);
  }
  if (input.alt) return false;
  if (input.shift) return AGENT_MOD_SHIFT.has(key);
  return AGENT_MOD.has(key) || /^[1-9]$/.test(key);
}
