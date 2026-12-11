/** What the error page takes from its own address. */
import { parseUrl, webUrlOrNull } from './urls';

export interface ErrorPageParams {
  /** Short description of the failure, as plain lower-case words. Null when there is none. */
  error: string | null;
  /** The web address that failed, or null when the parameter is not an `http(s)` address. */
  failedUrl: string | null;
  /** The `http:` address that was upgraded and failed, or null. */
  insecure: string | null;
}

/**
 * Reads the parameters of the error page. The description is reduced to letters, digits and
 * spaces; the addresses are kept only when they parse as web addresses, so nothing else can
 * ever become the target of the "Try Again" link.
 */
export function errorPageParams(params: URLSearchParams): ErrorPageParams {
  const rawError = params.get('error');
  const error = rawError
    ? rawError
        .slice(0, 120)
        .replace(/^ERR_/, '')
        .replace(/[^A-Za-z0-9]+/g, ' ')
        .trim()
        .toLowerCase() || 'unknown error'
    : null;
  const insecureUrl = parseUrl(params.get('insecure'));
  return {
    error,
    failedUrl: webUrlOrNull(params.get('url')),
    insecure: insecureUrl && insecureUrl.protocol === 'http:' && insecureUrl.hostname !== '' ? insecureUrl.href : null,
  };
}
