import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

/**
 * Outbound request guard for URLs supplied through the API (webhook targets,
 * model provider base URLs, one-time code inboxes).
 * A URL is only contacted when every address its host resolves to is allowed,
 * and the connection is pinned to the address that was checked, so a second
 * DNS answer cannot redirect it somewhere else. Redirects are followed hop by
 * hop through the same checks.
 */

export type AddressClass = 'public' | 'loopback' | 'private' | 'link_local' | 'metadata' | 'reserved';

export interface TargetPolicy {
  /**
   * Allow loopback and private network targets (and plain `http`). Meant for
   * local development. Link-local and metadata addresses stay refused.
   */
  allowPrivateTargets: boolean;
  /**
   * Hosts (`host` or `host:port`, lower-case) that may be contacted even though
   * they are loopback, private or link-local, and over plain `http`. Each entry
   * is an explicit decision of the operator; metadata addresses stay refused.
   */
  allowedHosts?: readonly string[];
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type LookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return bytes.every((byte) => byte >= 0 && byte <= 255) ? bytes : null;
}

function parseIpv6(input: string): number[] | null {
  let address = input.split('%')[0] as string;
  // An embedded dotted quad occupies the last two groups.
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const high = (((v4[0] as number) << 8) | (v4[1] as number)).toString(16);
    const low = (((v4[2] as number) << 8) | (v4[3] as number)).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? (halves[0] as string).split(':') : [];
  const rest = halves.length === 2 && halves[1] ? (halves[1] as string).split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...new Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

function classifyV4(b: number[]): AddressClass {
  const [a, c, d, e] = b as [number, number, number, number];
  if (a === 169 && c === 254) return d === 169 && e === 254 ? 'metadata' : 'link_local';
  if (a === 127) return 'loopback';
  if (a === 10 || (a === 172 && c >= 16 && c <= 31) || (a === 192 && c === 168)) return 'private';
  if (a === 100 && c >= 64 && c <= 127) return 'private';
  if (a === 0 || a >= 224) return 'reserved';
  if (a === 192 && c === 0 && (d === 0 || d === 2)) return 'reserved';
  if (a === 198 && (c === 18 || c === 19)) return 'reserved';
  if ((a === 198 && c === 51 && d === 100) || (a === 203 && c === 0 && d === 113)) return 'reserved';
  return 'public';
}

function classifyV6(b: number[]): AddressClass {
  const zero = (from: number, to: number): boolean => b.slice(from, to).every((byte) => byte === 0);
  if (zero(0, 15)) return b[15] === 1 ? 'loopback' : b[15] === 0 ? 'reserved' : classifyV4(b.slice(12));
  // IPv4-mapped, IPv4-compatible, NAT64 and 6to4 addresses carry an IPv4 address.
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return classifyV4(b.slice(12));
  if (zero(0, 12)) return classifyV4(b.slice(12));
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return classifyV4(b.slice(12));
  if (b[0] === 0x20 && b[1] === 0x02) return classifyV4(b.slice(2, 6));
  // fd00:ec2::254 is a cloud metadata endpoint.
  if (b[0] === 0xfd && b[1] === 0 && b[2] === 0x0e && b[3] === 0xc2 && zero(4, 14) && b[14] === 0x02 && b[15] === 0x54) return 'metadata';
  const first = b[0] as number;
  if ((first & 0xfe) === 0xfc) return 'private';
  if (first === 0xfe && ((b[1] as number) & 0xc0) === 0x80) return 'link_local';
  if (first === 0xfe && ((b[1] as number) & 0xc0) === 0xc0) return 'private';
  if (first === 0xff) return 'reserved';
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return 'reserved';
  return 'public';
}

/** Classifies an IP address literal. Anything unparseable is `reserved`. */
export function classifyAddress(address: string): AddressClass {
  const bare = address.replace(/^\[|\]$/g, '');
  const v4 = parseIpv4(bare);
  if (v4) return classifyV4(v4);
  const v6 = parseIpv6(bare);
  return v6 ? classifyV6(v6) : 'reserved';
}

export function isAddressAllowed(address: string, policy: TargetPolicy, listed = false): boolean {
  const kind = classifyAddress(address);
  if (kind === 'public') return true;
  if (listed) return kind === 'loopback' || kind === 'private' || kind === 'link_local';
  return policy.allowPrivateTargets && (kind === 'loopback' || kind === 'private');
}

/** True when the operator listed the URL's host (with or without its port) as an allowed target. */
export function isListedTarget(url: URL, policy: TargetPolicy): boolean {
  if (!policy.allowedHosts?.length) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return policy.allowedHosts.some((entry) => {
    const wanted = entry.trim().toLowerCase();
    return wanted === host || wanted === `${host}:${port}`;
  });
}

const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'metadata.azure.internal']);

function describe(kind: AddressClass): string {
  return kind === 'link_local' ? 'link-local' : kind;
}

/**
 * Checks everything that can be decided without resolving names: scheme,
 * embedded credentials, IP literals and well-known internal host names.
 */
export function checkTargetUrl(input: string | URL, policy: TargetPolicy): URL {
  let url: URL;
  try {
    url = typeof input === 'string' ? new URL(input) : input;
  } catch {
    throw new SsrfError('The URL is not valid.');
  }
  const listed = isListedTarget(url, policy);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (policy.allowPrivateTargets || listed))) {
    throw new SsrfError('The URL must use https.');
  }
  if (url.username || url.password) throw new SsrfError('The URL must not carry credentials.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new SsrfError('The URL has no host.');
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) {
    const kind = classifyAddress(bare);
    if (!isAddressAllowed(bare, policy, listed)) throw new SsrfError(`Targets on ${describe(kind)} addresses are not allowed.`);
    return url;
  }
  if (METADATA_HOSTS.has(host)) throw new SsrfError('Metadata endpoints are not allowed.');
  const internal =
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal');
  if ((internal || !host.includes('.')) && !policy.allowPrivateTargets && !listed) {
    throw new SsrfError('Targets on internal host names are not allowed.');
  }
  return url;
}

export const systemLookup: LookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family }));
};

/** Resolves the host of a checked URL and returns the address to connect to. */
export async function resolveTarget(url: URL, policy: TargetPolicy, lookup: LookupFn = systemLookup): Promise<ResolvedAddress> {
  checkTargetUrl(url, policy);
  const bare = url.hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(bare);
  if (literal) return { address: bare, family: literal };
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(bare);
  } catch {
    throw new SsrfError(`Could not resolve ${bare}.`);
  }
  if (addresses.length === 0) throw new SsrfError(`Could not resolve ${bare}.`);
  // One bad answer is enough to refuse: the connection could land on any of them.
  const listed = isListedTarget(url, policy);
  for (const entry of addresses) {
    if (!isAddressAllowed(entry.address, policy, listed)) {
      throw new SsrfError(`${bare} resolves to a ${describe(classifyAddress(entry.address))} address, which is not allowed.`);
    }
  }
  return addresses[0] as ResolvedAddress;
}

export interface SafeRequestOptions {
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
  policy: TargetPolicy;
  lookup?: LookupFn;
  /** Redirect hops (307 / 308) to follow. Defaults to 3; `0` refuses every redirect. */
  maxRedirects?: number;
  /** Keep the response body, up to this many bytes. Without it the body is discarded. */
  maxBodyBytes?: number;
}

export interface SafeResponse {
  status: number;
  /** The URL that produced the final response. */
  url: string;
  /** Only present when `maxBodyBytes` was given. Cut at that size. */
  body?: string;
}

function requestOnce(
  url: URL,
  target: ResolvedAddress,
  options: SafeRequestOptions,
): Promise<{ status: number; location?: string; body?: string }> {
  return new Promise((resolve, reject) => {
    const keep = options.maxBodyBytes;
    const limit = keep ?? 64 * 1024;
    const chunks: Buffer[] = [];
    let timedOut = false;
    const secure = url.protocol === 'https:';
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const pinned = (
      _hostname: string,
      lookupOptions: { all?: boolean } | number,
      callback: (error: Error | null, address: string | ResolvedAddress[], family?: number) => void,
    ): void => {
      if (typeof lookupOptions === 'object' && lookupOptions.all) callback(null, [target]);
      else callback(null, target.address, target.family);
    };
    const request = (secure ? https : http).request(
      {
        protocol: url.protocol,
        host: hostname,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers: { ...options.headers, Host: url.host },
        lookup: pinned as never,
        agent: false,
        ...(secure && !isIP(hostname) ? { servername: hostname } : {}),
      },
      (response) => {
        const location = response.headers.location;
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          if (keep !== undefined && received < limit) chunks.push(chunk.subarray(0, limit - received));
          received += chunk.length;
          if (received > limit) response.destroy();
        });
        const done = (): void => {
          clearTimeout(timer);
          if (timedOut) return reject(new Error('timed out'));
          resolve({
            status: response.statusCode ?? 0,
            location,
            ...(keep !== undefined ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
          });
        };
        response.on('end', done);
        response.on('close', done);
        response.on('error', done);
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      request.destroy(new Error('timed out'));
    }, options.timeoutMs);
    request.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    request.end(options.body);
  });
}

/** Sends a request to an untrusted URL. Throws `SsrfError` when a hop is refused. */
export async function safeRequest(input: string, options: SafeRequestOptions): Promise<SafeResponse> {
  let url = checkTargetUrl(input, options.policy);
  const maxRedirects = options.maxRedirects ?? 3;
  for (let hop = 0; ; hop += 1) {
    const target = await resolveTarget(url, options.policy, options.lookup);
    const response = await requestOnce(url, target, options);
    if ((response.status !== 307 && response.status !== 308) || !response.location) {
      return { status: response.status, url: url.toString(), ...(response.body !== undefined ? { body: response.body } : {}) };
    }
    if (hop >= maxRedirects) throw new SsrfError('Too many redirects.');
    let next: URL;
    try {
      next = new URL(response.location, url);
    } catch {
      throw new SsrfError('The redirect target is not a valid URL.');
    }
    try {
      url = checkTargetUrl(next, options.policy);
    } catch (error) {
      throw new SsrfError(`Redirect refused: ${(error as Error).message}`);
    }
  }
}
