/**
 * Request origin checks. The API only answers requests addressed to a loopback
 * name (which defeats DNS rebinding) and, when a browser sent an `Origin`,
 * only if that origin is the platform itself or on the allow list (which
 * defeats cross-site requests from pages open in a browser).
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface OriginPolicy {
  /** Additional host names accepted in the `Host` header (server mode). */
  allowedHosts: string[];
  /** Additional origins accepted in the `Origin` header, e.g. `https://app.example`. */
  allowedOrigins: string[];
}

/** Splits a `Host` header value into a lower-cased host name and port. */
export function parseHostHeader(value: string | undefined): { hostname: string; port: string } | null {
  if (!value) return null;
  const host = value.trim().toLowerCase();
  if (!host || /[\s/@\\?#]/.test(host)) return null;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end === -1) return null;
    const rest = host.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return { hostname: host.slice(0, end + 1), port: rest.slice(1) };
  }
  const parts = host.split(':');
  if (parts.length > 2) return null;
  if (parts[1] !== undefined && !/^\d+$/.test(parts[1])) return null;
  return { hostname: parts[0] as string, port: parts[1] ?? '' };
}

export function isHostAllowed(hostHeader: string | undefined, policy: OriginPolicy): boolean {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  if (LOOPBACK_HOSTS.has(parsed.hostname)) return true;
  return policy.allowedHosts.some((allowed) => allowed.toLowerCase() === parsed.hostname);
}

export function isOriginAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  policy: OriginPolicy,
): boolean {
  if (originHeader === undefined || originHeader === '') return true;
  const origin = originHeader.trim().toLowerCase().replace(/\/+$/, '');
  if (policy.allowedOrigins.some((allowed) => allowed.toLowerCase().replace(/\/+$/, '') === origin)) return true;
  // The platform's own pages (live view) call back to the same host and port.
  const host = hostHeader?.trim().toLowerCase();
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return true;
  return false;
}

export function checkRequestOrigin(
  headers: { host?: string | undefined; origin?: string | string[] | undefined },
  policy: OriginPolicy,
): { ok: true } | { ok: false; message: string } {
  if (!isHostAllowed(headers.host, policy)) {
    return { ok: false, message: 'Host not allowed.' };
  }
  const origin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
  if (!isOriginAllowed(origin, headers.host, policy)) {
    return { ok: false, message: 'Origin not allowed.' };
  }
  return { ok: true };
}
