import type { BrowserStore } from '@bonnie/browser-core';
import { BaseWindow, dialog, type Session, type WebContents } from 'electron';
import { formatList, t, type MessageKey } from '../../shared/i18n';

/**
 * Granted without asking. Full screen and the pointer lock stay here because the browser
 * itself keeps the way out: it names the site when either starts, and Esc always ends it.
 */
const ALWAYS_ALLOWED = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'window-management', 'speaker-selection']);
/**
 * Never granted. A page holding the keyboard would receive Esc and the system shortcuts
 * itself, which is exactly what the way out of full screen depends on.
 */
const ALWAYS_DENIED = new Set(['keyboardLock']);

/** The answer for permissions that are never asked about, or null when the site settings decide. */
export function fixedPermission(permission: string): boolean | null {
  if (ALWAYS_DENIED.has(permission)) return false;
  return ALWAYS_ALLOWED.has(permission) ? true : null;
}

const LABELS: Record<string, MessageKey> = {
  camera: 'permissions.what.camera',
  microphone: 'permissions.what.microphone',
  geolocation: 'permissions.what.geolocation',
  notifications: 'permissions.what.notifications',
  'clipboard-read': 'permissions.what.clipboardRead',
  midi: 'permissions.what.midi',
  'display-capture': 'permissions.what.displayCapture',
  openExternal: 'permissions.what.openExternal',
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
 * through a native prompt. Private sessions never persist a decision. `store` holds the
 * decisions of the user profile the session belongs to; a session that belongs to none (an
 * agent session) passes null and only ever has the answers given while it runs.
 */
export function attachPermissions(
  session: Session,
  store: BrowserStore | null,
  options: {
    persist: boolean;
    /** Called when a permission that is granted without asking is given to a page. */
    granted?: (contents: WebContents, permission: string) => void;
  },
): void {
  const temporary = new Map<string, 'allow' | 'block'>();
  const lookup = (origin: string, name: string): 'allow' | 'block' | 'ask' => {
    const key = `${origin} ${name}`;
    return temporary.get(key) ?? store?.siteSettings.getPermission(origin, name) ?? 'ask';
  };
  const persist = options.persist && store !== null;

  session.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const fixed = fixedPermission(permission);
    if (fixed !== null) return fixed;
    const origin = originOf(requestingOrigin || details.requestingUrl || '');
    if (!origin) return false;
    return names(permission, details.mediaType ? [details.mediaType] : undefined).every((name) => lookup(origin, name) !== 'block');
  });

  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const fixed = fixedPermission(permission);
    if (fixed !== null) {
      // Told before the answer, so the window names the site by the time the grant takes effect.
      if (fixed && contents) options.granted?.(contents, permission);
      return callback(fixed);
    }
    const origin = originOf(details.requestingUrl || contents.getURL());
    if (!origin) return callback(false);
    const wanted = names(permission, (details as { mediaTypes?: string[] }).mediaTypes);
    const values = wanted.map((name) => lookup(origin, name));
    if (values.includes('block')) return callback(false);
    if (values.every((value) => value === 'allow')) return callback(true);
    const host = new URL(origin).host;
    const what = formatList(wanted.map((name) => (LABELS[name] ? t(LABELS[name]) : name)));
    const parent = BaseWindow.getFocusedWindow() ?? BaseWindow.getAllWindows()[0];
    const box = {
      type: 'question' as const,
      buttons: [t('permissions.allow'), t('permissions.deny')],
      defaultId: 1,
      cancelId: 1,
      message: t('permissions.question', { host, what }),
      checkboxLabel: persist ? t('permissions.remember') : undefined,
      checkboxChecked: false,
    };
    void (parent ? dialog.showMessageBox(parent, box) : dialog.showMessageBox(box)).then(({ response, checkboxChecked }) => {
      const decision = response === 0 ? 'allow' : 'block';
      for (const name of wanted) {
        if (checkboxChecked && persist && store) store.siteSettings.setPermission(origin, name, decision);
        else temporary.set(`${origin} ${name}`, decision);
      }
      callback(response === 0);
    });
  });
}
