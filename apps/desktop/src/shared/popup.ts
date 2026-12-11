/** Pure helpers for popup windows: what their address strip shows and where they may sit. */
import type { Locale } from './i18n/locale';
import { INTERNAL_SCHEME, type Rect, type ThemeMode } from './types';

import { isLoopbackHost, parseUrl } from './urls';

/**
 * `neutral` is for documents without an address of their own (`about:blank`, `about:srcdoc`):
 * their content is written by whoever opened them, so they are never shown as a browser page.
 */
export type PageSecurity = 'secure' | 'insecure' | 'internal' | 'local' | 'neutral';

/** Height of the address strip at the top of a popup window, in DIPs. */
export const POPUP_BAR_HEIGHT = 34;
/** Smallest outer size a popup window may have, so the strip always stays readable. */
export const POPUP_MIN_WIDTH = 320;
export const POPUP_MIN_HEIGHT = 240;
/** Page size used when `window.open` did not ask for one. */
export const POPUP_DEFAULT_WIDTH = 520;
export const POPUP_DEFAULT_HEIGHT = 640;

/** Security class of an address, as shown by the address field of a tab and of a popup. */
export function pageSecurity(url: string): PageSecurity {
  if (!url) return 'neutral';
  const parsed = parseUrl(url);
  if (!parsed) return 'insecure';
  switch (parsed.protocol) {
    case `${INTERNAL_SCHEME}:`:
      return 'internal';
    case 'about:':
      return 'neutral';
    case 'https:':
      return 'secure';
    case 'file:':
      return 'local';
    case 'http:':
      // Only the exact parsed host decides: a name that merely starts like a local one is not local.
      return isLoopbackHost(parsed.hostname) ? 'local' : 'insecure';
    default:
      return 'insecure';
  }
}

/** True for documents that have no address of their own and take the origin of their creator. */
export function isOwnerlessAddress(url: string): boolean {
  return !url || parseUrl(url)?.protocol === 'about:';
}

export type PopupSecurity = PageSecurity | 'certificate-error' | 'error';

/** Everything the address strip of a popup displays. Built in the main process only. */
export interface PopupBarState {
  security: PopupSecurity;
  /** Scheme with its separator, e.g. `https://` or `about:`. */
  scheme: string;
  /** Host in its ASCII (punycode) form, or the rest of the address when it has no host. */
  host: string;
  /** Port with its leading colon, or an empty string for the default port. */
  port: string;
  loading: boolean;
  theme: ThemeMode;
  /** The interface language the strip writes its indicator in. */
  locale: Locale;
}

export interface OriginParts {
  scheme: string;
  host: string;
  port: string;
}

/**
 * Splits an address into the parts of its origin. The host comes out of the URL parser, so
 * international names are in punycode and user-info, path, query and fragment never show up.
 */
export function originParts(url: string): OriginParts {
  if (!url) return { scheme: 'about:', host: 'blank', port: '' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { scheme: '', host: url.slice(0, 256), port: '' };
  }
  if (parsed.protocol === 'blob:') {
    // A blob address carries the origin that created it.
    const inner = originParts(parsed.pathname);
    return inner.scheme && inner.scheme !== 'blob:' ? { ...inner, scheme: `blob:${inner.scheme}` } : { scheme: 'blob:', host: '', port: '' };
  }
  if (parsed.protocol === 'file:') {
    let name = parsed.pathname.split('/').pop() ?? '';
    try {
      name = decodeURIComponent(name);
    } catch {
      /* keep the encoded name */
    }
    return { scheme: 'file://', host: name, port: '' };
  }
  if (parsed.hostname) {
    return { scheme: `${parsed.protocol}//`, host: parsed.hostname, port: parsed.port ? `:${parsed.port}` : '' };
  }
  // about:blank, data:, javascript: and friends have no host; never show their payload.
  if (parsed.protocol === 'about:') return { scheme: 'about:', host: parsed.pathname.slice(0, 64), port: '' };
  return { scheme: parsed.protocol, host: '', port: '' };
}

const ELLIPSIS = '…';

/**
 * Shortens a host from the left: the end of a host name is the part that identifies the site,
 * so `very.long.prefix.example.com` becomes `…fix.example.com`, never `very.long.pre…`.
 */
export function truncateHostLeft(host: string, max: number): string {
  const limit = Math.max(2, Math.floor(max));
  if (host.length <= limit) return host;
  return ELLIPSIS + host.slice(host.length - (limit - 1));
}

/** Origin text for the strip, with the host cut on the left when it exceeds `maxHost` characters. */
export function formatOrigin(parts: OriginParts, maxHost = Number.POSITIVE_INFINITY): string {
  const host = Number.isFinite(maxHost) ? truncateHostLeft(parts.host, maxHost) : parts.host;
  return `${parts.scheme}${host}${parts.port}`;
}

/** Chromium network errors -200..-299 are certificate errors. */
export function isCertificateError(code: number): boolean {
  return code <= -200 && code > -300;
}

/** Security shown for a popup; a failed load never keeps the padlock of the address it wanted. */
export function popupSecurity(url: string, failure: number | null): PopupSecurity {
  if (failure !== null) return isCertificateError(failure) ? 'certificate-error' : 'error';
  return pageSecurity(url || 'about:blank');
}

/**
 * What the strip of a popup shows. A document with an address shows that address. A blank
 * document shows the origin that owns it (the page that opened and writes it) with the neutral
 * indicator; when that origin is unknown or opaque it shows `about:blank`, still neutral.
 */
export function popupDisplay(url: string, ownerOrigin: string | null, failure: number | null): OriginParts & { security: PopupSecurity } {
  if (failure === null && isOwnerlessAddress(url)) {
    const owner = ownerOrigin ? parseUrl(ownerOrigin) : null;
    const usable = owner !== null && owner.hostname !== '' && (owner.protocol === 'http:' || owner.protocol === 'https:');
    return { ...originParts(usable ? owner.origin : url || 'about:blank'), security: 'neutral' };
  }
  return { ...originParts(url), security: popupSecurity(url, failure) };
}

const TITLE_MAX = 120;

/**
 * Title of the operating system window of a popup. The origin always comes first, so a title
 * chosen by the page never stands alone in the task bar or the window switcher.
 */
export function popupWindowTitle(origin: string, pageTitle: string): string {
  // eslint-disable-next-line no-control-regex
  const title = pageTitle.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  if (!title || title === origin) return origin || 'Bonnie';
  return origin ? `${origin} — ${title}` : title;
}

export interface PopupPlacement {
  width?: number;
  height?: number;
  left?: number;
  top?: number;
}

const PLACEMENT_KEYS: Record<string, keyof PopupPlacement> = {
  width: 'width',
  innerwidth: 'width',
  height: 'height',
  innerheight: 'height',
  left: 'left',
  screenx: 'left',
  top: 'top',
  screeny: 'top',
};

/**
 * Reads the only things a page may decide about its popup: the size of the page area and the
 * position. Every other feature (`toolbar=no`, `location=no`, `frame=false`, `kiosk`,
 * `fullscreen`, `transparent`, `alwaysOnTop`, web preferences, ...) is dropped on purpose.
 */
export function parsePopupFeatures(features: string): PopupPlacement {
  const placement: PopupPlacement = {};
  for (const entry of features.split(/[,\s]+/)) {
    const [rawKey, rawValue = ''] = entry.split('=');
    const key = PLACEMENT_KEYS[(rawKey ?? '').trim().toLowerCase()];
    if (!key || placement[key] !== undefined) continue;
    const value = Number.parseInt(rawValue.trim(), 10);
    if (Number.isFinite(value) && Math.abs(value) < 100_000) placement[key] = value;
  }
  return placement;
}

/**
 * Fits a window rectangle into the work area of a display: at least the minimum size, never
 * larger than the work area, and entirely inside it. A missing position centres the window.
 */
export function clampPopupBounds(wanted: { x?: number; y?: number; width: number; height: number }, workArea: Rect): Rect {
  const fit = (value: number, min: number, max: number): number => Math.round(Math.min(Math.max(Number.isFinite(value) ? value : min, min), Math.max(min, max)));
  const width = fit(wanted.width, Math.min(POPUP_MIN_WIDTH, workArea.width), workArea.width);
  const height = fit(wanted.height, Math.min(POPUP_MIN_HEIGHT, workArea.height), workArea.height);
  const x = wanted.x === undefined ? workArea.x + (workArea.width - width) / 2 : wanted.x;
  const y = wanted.y === undefined ? workArea.y + (workArea.height - height) / 2 : wanted.y;
  return {
    x: fit(x, workArea.x, workArea.x + workArea.width - width),
    y: fit(y, workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  };
}
