import { ApiError } from '../errors.js';

/**
 * Where a session may be sent by a caller. A session browser runs with the
 * rights of the person who started the platform, so the address of a page is
 * limited to what web content can be: local files, the browser's own pages
 * and addresses handled by other applications are never loaded on request.
 */

/**
 * Schemes a DevTools Protocol client may navigate to or open a page with. The
 * wider of the two lists: it is named explicitly by the gateway's method
 * policy and by the check on pages that are already open, and nowhere else.
 */
export const PROTOCOL_NAVIGATION_SCHEMES: readonly string[] = [
  'http:',
  'https:',
  'about:',
  'data:',
  'blob:',
  'javascript:',
  // Pages of the extensions installed in the session itself.
  'chrome-extension:',
];

/**
 * Schemes accepted wherever the platform itself navigates: the REST routes,
 * tasks, the agent, login flows and a session's initial address. This is the
 * default of the checks below.
 */
export const REST_NAVIGATION_SCHEMES: readonly string[] = ['http:', 'https:', 'about:', 'data:'];

/** `about:` pages that are plain documents. Every other one is an alias of a browser page. */
const ABOUT_PAGES = new Set(['blank', 'srcdoc']);

export type NavigationCheck = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Decides whether an address may be loaded. The address is parsed first and
 * judged by its parsed scheme; an address that does not parse is refused.
 * On success `url` is what should be handed to the browser.
 */
export function checkNavigationUrl(
  value: unknown,
  schemes: readonly string[] = REST_NAVIGATION_SCHEMES,
): NavigationCheck {
  if (typeof value !== 'string') return { ok: false, reason: 'The URL must be a string.' };
  if (value.length > 2 * 1024 * 1024) return { ok: false, reason: 'The URL is too long.' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'Cannot navigate to invalid URL' };
  }
  const scheme = url.protocol.toLowerCase();
  if (!schemes.includes(scheme)) return { ok: false, reason: `URLs with the scheme ${scheme} cannot be opened in a session.` };
  if (scheme === 'about:') {
    if (!ABOUT_PAGES.has(url.pathname.toLowerCase())) {
      return { ok: false, reason: `about:${url.pathname} cannot be opened in a session.` };
    }
    return { ok: true, url: url.href };
  }
  // The body of these is content; it is passed on exactly as it was given.
  if (scheme === 'data:' || scheme === 'javascript:') return { ok: true, url: value };
  return { ok: true, url: url.href };
}

/** The address to hand to the browser, or an API error saying why it is refused. */
export function assertNavigableUrl(value: unknown, schemes: readonly string[] = REST_NAVIGATION_SCHEMES): string {
  const check = checkNavigationUrl(value, schemes);
  if (!check.ok) {
    throw ApiError.badRequest(check.reason === 'Cannot navigate to invalid URL' ? 'Invalid URL.' : check.reason);
  }
  return check.url;
}
