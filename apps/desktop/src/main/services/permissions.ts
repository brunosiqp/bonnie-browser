import type { BrowserStore } from '@bonnie/browser-core';
import { BaseWindow, dialog, type Session } from 'electron';

const ALWAYS_ALLOWED = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'keyboardLock', 'window-management', 'speaker-selection']);

const LABELS: Record<string, string> = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'read the clipboard',
  midi: 'use your MIDI devices',
  'display-capture': 'share your screen',
  openExternal: 'open another application',
};

function names(permission: string, mediaTypes?: readonly string[]): string[] {
  if (permission === 'media') {
    const list: string[] = [];
    if (!mediaTypes || mediaTypes.includes('video')) list.push('camera');
    if (!mediaTypes || mediaTypes.includes('audio')) list.push('microphone');
    return list;
  }
  if (permission === 'midiSysex') return ['midi'];
  return [permission];
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Site permission handling: stored decisions are honoured, unknown ones are asked once
 * through a native prompt. Private sessions never persist a decision.
 */
export function attachPermissions(session: Session, store: BrowserStore, options: { persist: boolean }): void {
  const temporary = new Map<string, 'allow' | 'block'>();
  const lookup = (origin: string, name: string): 'allow' | 'block' | 'ask' => {
    const key = `${origin} ${name}`;
    return temporary.get(key) ?? store.siteSettings.getPermission(origin, name);
  };

  session.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    if (ALWAYS_ALLOWED.has(permission)) return true;
    const origin = originOf(requestingOrigin || details.requestingUrl || '');
    if (!origin) return false;
    return names(permission, details.mediaType ? [details.mediaType] : undefined).every((name) => lookup(origin, name) !== 'block');
  });

  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (ALWAYS_ALLOWED.has(permission)) return callback(true);
    const origin = originOf(details.requestingUrl || contents.getURL());
    if (!origin) return callback(false);
    const wanted = names(permission, (details as { mediaTypes?: string[] }).mediaTypes);
    const values = wanted.map((name) => lookup(origin, name));
    if (values.includes('block')) return callback(false);
    if (values.every((value) => value === 'allow')) return callback(true);
    const host = new URL(origin).host;
    const what = wanted.map((name) => LABELS[name] ?? name).join(' and ');
    const parent = BaseWindow.getFocusedWindow() ?? BaseWindow.getAllWindows()[0];
    const box = {
      type: 'question' as const,
      buttons: ['Allow', 'Don’t Allow'],
      defaultId: 1,
      cancelId: 1,
      message: `Allow “${host}” to ${what}?`,
      checkboxLabel: options.persist ? 'Remember my decision for this site' : undefined,
      checkboxChecked: false,
    };
    void (parent ? dialog.showMessageBox(parent, box) : dialog.showMessageBox(box)).then(({ response, checkboxChecked }) => {
      const decision = response === 0 ? 'allow' : 'block';
      for (const name of wanted) {
        if (checkboxChecked && options.persist) store.siteSettings.setPermission(origin, name, decision);
        else temporary.set(`${origin} ${name}`, decision);
      }
      callback(response === 0);
    });
  });
}
