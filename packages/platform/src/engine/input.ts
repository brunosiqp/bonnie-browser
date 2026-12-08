import { delay } from '../util/ids.js';

/** Sends one protocol command to the page that receives the input. */
export type PageSend = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

export type MouseButton = 'left' | 'middle' | 'right';

const BUTTON_MASK: Record<MouseButton, number> = { left: 1, right: 2, middle: 4 };

export const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
type ModifierName = keyof typeof MODIFIER_BITS;

export interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  modifier?: ModifierName;
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  del: { key: 'Delete', code: 'Delete', keyCode: 46 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  ins: { key: 'Insert', code: 'Insert', keyCode: 45 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  control: { key: 'Control', code: 'ControlLeft', keyCode: 17, modifier: 'Control' },
  ctrl: { key: 'Control', code: 'ControlLeft', keyCode: 17, modifier: 'Control' },
  shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, modifier: 'Shift' },
  alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, modifier: 'Alt' },
  option: { key: 'Alt', code: 'AltLeft', keyCode: 18, modifier: 'Alt' },
  meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, modifier: 'Meta' },
  cmd: { key: 'Meta', code: 'MetaLeft', keyCode: 91, modifier: 'Meta' },
  command: { key: 'Meta', code: 'MetaLeft', keyCode: 91, modifier: 'Meta' },
  win: { key: 'Meta', code: 'MetaLeft', keyCode: 91, modifier: 'Meta' },
  super: { key: 'Meta', code: 'MetaLeft', keyCode: 91, modifier: 'Meta' },
};
for (let index = 1; index <= 12; index += 1) {
  NAMED_KEYS[`f${index}`] = { key: `F${index}`, code: `F${index}`, keyCode: 111 + index };
}

/** Resolves a key name ("Control", "a", "Enter", "F5", ...) to a key definition. */
export function resolveKey(name: string): KeyDefinition {
  const named = NAMED_KEYS[name.toLowerCase()];
  if (named) return named;
  const chars = Array.from(name);
  if (chars.length !== 1) throw new Error(`Unknown key: ${name}`);
  const char = chars[0] as string;
  if (/^[a-z]$/i.test(char)) {
    return { key: char, code: `Key${char.toUpperCase()}`, keyCode: char.toUpperCase().charCodeAt(0), text: char };
  }
  if (/^[0-9]$/.test(char)) {
    return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), text: char };
  }
  return { key: char, code: '', keyCode: 0, text: char };
}

/** Splits `["Control+Shift", "p"]` style input into individual key names. */
export function normalizeShortcut(keys: string[]): string[] {
  const out: string[] = [];
  for (const entry of keys) {
    if (entry.length > 1 && entry.includes('+')) {
      out.push(...entry.split('+').map((part) => (part === '' ? '+' : part.trim())).filter(Boolean));
    } else {
      out.push(entry);
    }
  }
  return out;
}

/** Pointer state kept per session so that separate down / move / up calls compose. */
export class PointerState {
  x = 0;
  y = 0;
  buttons = 0;
}

export async function mouseMove(send: PageSend, pointer: PointerState, x: number, y: number): Promise<void> {
  pointer.x = x;
  pointer.y = y;
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: pointer.buttons, button: 'none' });
}

export async function mouseDown(
  send: PageSend,
  pointer: PointerState,
  x: number,
  y: number,
  button: MouseButton = 'left',
  clickCount = 1,
): Promise<void> {
  pointer.x = x;
  pointer.y = y;
  pointer.buttons |= BUTTON_MASK[button];
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button,
    buttons: pointer.buttons,
    clickCount,
  });
}

export async function mouseUp(
  send: PageSend,
  pointer: PointerState,
  x: number,
  y: number,
  button: MouseButton = 'left',
  clickCount = 1,
): Promise<void> {
  pointer.x = x;
  pointer.y = y;
  pointer.buttons &= ~BUTTON_MASK[button];
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button,
    buttons: pointer.buttons,
    clickCount,
  });
}

export async function mouseClick(
  send: PageSend,
  pointer: PointerState,
  x: number,
  y: number,
  button: MouseButton = 'left',
  clicks = 1,
): Promise<void> {
  await mouseMove(send, pointer, x, y);
  for (let count = 1; count <= clicks; count += 1) {
    await mouseDown(send, pointer, x, y, button, count);
    await mouseUp(send, pointer, x, y, button, count);
  }
}

export async function dragAndDrop(
  send: PageSend,
  pointer: PointerState,
  from: { x: number; y: number },
  to: { x: number; y: number },
  button: MouseButton = 'left',
): Promise<void> {
  await mouseMove(send, pointer, from.x, from.y);
  await mouseDown(send, pointer, from.x, from.y, button);
  const steps = 12;
  for (let step = 1; step <= steps; step += 1) {
    const ratio = step / steps;
    await mouseMove(send, pointer, from.x + (to.x - from.x) * ratio, from.y + (to.y - from.y) * ratio);
  }
  await mouseUp(send, pointer, to.x, to.y, button);
}

export async function scroll(
  send: PageSend,
  pointer: PointerState,
  options: { x: number; y: number; deltaX?: number; deltaY: number; steps?: number },
): Promise<void> {
  const steps = Math.max(1, options.steps ?? 1);
  const deltaX = (options.deltaX ?? 0) / steps;
  const deltaY = options.deltaY / steps;
  pointer.x = options.x;
  pointer.y = options.y;
  for (let step = 0; step < steps; step += 1) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: options.x,
      y: options.y,
      deltaX,
      deltaY,
      buttons: pointer.buttons,
    });
    if (steps > 1) await delay(16);
  }
}

async function pressKey(send: PageSend, definition: KeyDefinition, modifiers = 0): Promise<void> {
  const base = {
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.keyCode,
    nativeVirtualKeyCode: definition.keyCode,
    modifiers,
  };
  await send('Input.dispatchKeyEvent', {
    ...base,
    type: definition.text ? 'keyDown' : 'rawKeyDown',
    ...(definition.text ? { text: definition.text, unmodifiedText: definition.text } : {}),
  });
  await send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

/** Types text character by character, as key presses where a key exists for the character. */
export async function typeText(send: PageSend, text: string, delayMs = 0): Promise<void> {
  const chars = Array.from(text.replace(/\r\n/g, '\n'));
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] as string;
    if (char === '\n' || char === '\r') await pressKey(send, resolveKey('Enter'));
    else if (char === '\t') await pressKey(send, resolveKey('Tab'));
    else if (/^[\x20-\x7e]$/.test(char)) {
      const definition = resolveKey(char);
      const shifted = /^[A-Z]$/.test(char);
      await pressKey(send, definition, shifted ? MODIFIER_BITS.Shift : 0);
    } else {
      await send('Input.insertText', { text: char });
    }
    if (delayMs > 0 && index < chars.length - 1) await delay(delayMs);
  }
}

/** Presses the given keys together: modifiers first, released in reverse order. */
export async function keyboardShortcut(send: PageSend, keys: string[], holdTimeMs = 0): Promise<void> {
  const definitions = normalizeShortcut(keys).map(resolveKey);
  let modifiers = 0;
  const pressed: Array<{ definition: KeyDefinition; modifiers: number }> = [];
  for (const definition of definitions) {
    if (definition.modifier) modifiers |= MODIFIER_BITS[definition.modifier];
    // With Control, Alt or Meta held a key is a command, not text input.
    const command = (modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta)) !== 0;
    const text = definition.modifier || command ? undefined : definition.text;
    const shiftedText =
      text && (modifiers & MODIFIER_BITS.Shift) !== 0 && /^[a-z]$/.test(text) ? text.toUpperCase() : text;
    await send('Input.dispatchKeyEvent', {
      type: shiftedText ? 'keyDown' : 'rawKeyDown',
      key: shiftedText && shiftedText.length === 1 && definition.code.startsWith('Key') ? shiftedText : definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode,
      modifiers,
      ...(shiftedText ? { text: shiftedText, unmodifiedText: definition.text } : {}),
    });
    pressed.push({ definition, modifiers });
  }
  if (holdTimeMs > 0) await delay(holdTimeMs);
  for (const { definition } of pressed.reverse()) {
    if (definition.modifier) modifiers &= ~MODIFIER_BITS[definition.modifier];
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode,
      modifiers,
    });
  }
}
