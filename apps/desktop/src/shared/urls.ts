/**
 * Address checks shared by the main process and the renderers. Every decision is taken on the
 * parsed address: the URL parser drops tabs and line breaks and trims control characters the
 * same way the browser engine does before it navigates, so what is checked is what gets loaded.
 */
import { INTERNAL_SCHEME } from './types';

/** Parses an absolute address; anything the parser refuses is not an address. */
export function parseUrl(input: unknown): URL | null {
  if (typeof input !== 'string') return null;
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function isAboutBlank(url: URL): boolean {
  return url.protocol === 'about:' && url.pathname === 'blank';
}

/** True for the browser's own pages (`bonnie://…`). */
export function isInternalAddress(input: string): boolean {
  return parseUrl(input)?.protocol === `${INTERNAL_SCHEME}:`;
}

/**
 * Addresses an agent session may open: the web, a blank page, and documents carried in the
 * address itself. Browser pages, local files, extension pages, source views and script
 * addresses are all outside this list.
 */
export function agentUrlAllowed(input: unknown): boolean {
  const url = parseUrl(input);
  if (!url) return false;
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.hostname !== '';
  return isAboutBlank(url) || url.protocol === 'data:' || url.protocol === 'blob:';
}

/**
 * Addresses a web page may have the browser open on its behalf (`window.open` turned into a
 * tab, a link picked from the page menu). Narrower than what the person may type.
 */
export function pageOpenUrlAllowed(input: unknown): boolean {
  const url = parseUrl(input);
  if (!url) return false;
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.hostname !== '';
  return isAboutBlank(url) || url.protocol === 'blob:';
}

/** The address when it is a web address (`http:` or `https:`), otherwise null. */
export function webUrlOrNull(input: unknown): string | null {
  const url = parseUrl(input);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '' ? url.href : null;
}

function ipv4Octets(hostname: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const octets = match.slice(1).map(Number) as [number, number, number, number];
  return octets.every((octet) => octet <= 255) ? octets : null;
}

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

/**
 * True for a host name that always means this machine: `localhost`, a name under `.localhost`,
 * or a loopback address literal. The whole parsed host is compared, never a prefix.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '::1') return true;
  const octets = ipv4Octets(host);
  return octets !== null && octets[0] === 127;
}

const LOCAL_SUFFIXES = ['.local', '.localhost', '.test', '.internal'];

/**
 * True for hosts on this machine or on a private network, which rarely offer HTTPS: loopback,
 * the private IPv4 ranges, and the name suffixes reserved for local use.
 */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (isLoopbackHost(host)) return true;
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) return true;
  const octets = ipv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** True for `http://127.0.0.1`, `http://localhost` and `http://[::1]` addresses (any port). */
export function isLoopbackHttpUrl(input: unknown): boolean {
  const url = parseUrl(input);
  if (!url || url.protocol !== 'http:' || url.username !== '' || url.password !== '') return false;
  const host = bareHost(url.hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}
