import { BlockList, isIP } from 'node:net';
import { ApiError } from '../errors.js';
import type { TokenScope } from '../schema/requests.js';
import type { SessionTokenRecord, Store } from '../store/store.js';
import { newId, newSecret, sha256 } from '../util/ids.js';

export const DEFAULT_TOKEN_TTL_SECONDS = 24 * 3600;

export interface MintTokenOptions {
  expiresInSeconds?: number;
  singleUse?: boolean;
  allowedIps?: string[] | null;
}

export interface MintedToken {
  record: SessionTokenRecord;
  /** The secret. It is returned once and only its SHA-256 hash is stored. */
  secret: string;
}

export type TokenCheck =
  | { ok: true; token: SessionTokenRecord }
  | { ok: false; status: 401 | 403; message: string };

export interface VerifyTokenOptions {
  /** When given, the token must belong to this session. */
  sessionId?: string;
  /** Scopes that are acceptable for the operation. */
  scopes: readonly TokenScope[];
  remoteAddress?: string | null;
  /** Mark single-use tokens as used. Off for requests that only prepare a connection. */
  consume: boolean;
}

export function normalizeAddress(address: string | null | undefined): string {
  if (!address) return '';
  return address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
}

/** Validates entries such as `203.0.113.7` or `198.51.100.0/24`. */
export function parseAllowedIps(entries: string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefix, ...rest] = entry.trim().split('/');
    const family = isIP(address ?? '');
    if (!address || family === 0 || rest.length > 0) {
      throw ApiError.badRequest(`allowed_ips: "${entry}" is not an IP address or CIDR range.`);
    }
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) {
      list.addAddress(address, type);
      continue;
    }
    const bits = Number(prefix);
    if (!/^\d+$/.test(prefix) || bits > (family === 4 ? 32 : 128)) {
      throw ApiError.badRequest(`allowed_ips: "${entry}" is not an IP address or CIDR range.`);
    }
    list.addSubnet(address, bits, type);
  }
  return list;
}

export function isAddressAllowed(allowed: string[], remoteAddress: string | null | undefined): boolean {
  const address = normalizeAddress(remoteAddress);
  const family = isIP(address);
  if (family === 0) return false;
  try {
    return parseAllowedIps(allowed).check(address, family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

/**
 * Session tokens: scoped, expiring, optionally single-use credentials that can
 * be handed to end users instead of the API key. Only hashes are stored.
 */
export class SessionTokenService {
  constructor(private readonly store: Store) {}

  mint(sessionId: string, scope: TokenScope, options: MintTokenOptions = {}): MintedToken {
    if (options.allowedIps) parseAllowedIps(options.allowedIps);
    const secret = newSecret('st_');
    const now = Date.now();
    const record: SessionTokenRecord = {
      id: `tok_${newId()}`,
      sessionId,
      scope,
      tokenHash: sha256(secret),
      singleUse: options.singleUse ?? false,
      allowedIps: options.allowedIps ?? null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (options.expiresInSeconds ?? DEFAULT_TOKEN_TTL_SECONDS) * 1000).toISOString(),
      usedAt: null,
      revokedAt: null,
    };
    this.store.insertSessionToken(record);
    return { record, secret };
  }

  private isLive(token: SessionTokenRecord): boolean {
    if (token.revokedAt) return false;
    if (Date.parse(token.expiresAt) <= Date.now()) return false;
    if (token.singleUse && token.usedAt) return false;
    return true;
  }

  verify(secret: string | null | undefined, options: VerifyTokenOptions): TokenCheck {
    const invalid: TokenCheck = { ok: false, status: 401, message: 'Invalid or expired session token.' };
    if (!secret) return invalid;
    const token = this.store.getSessionTokenByHash(sha256(secret));
    if (!token || !this.isLive(token)) return invalid;
    if (options.sessionId && token.sessionId !== options.sessionId) return invalid;
    if (!options.scopes.includes(token.scope as TokenScope)) {
      return { ok: false, status: 403, message: 'The session token does not grant this access.' };
    }
    if (token.allowedIps && !isAddressAllowed(token.allowedIps, options.remoteAddress)) {
      return { ok: false, status: 403, message: 'The session token cannot be used from this address.' };
    }
    if (options.consume && token.singleUse && !this.store.consumeSessionToken(token.id)) return invalid;
    return { ok: true, token };
  }

  /** Tokens that still work, oldest first. */
  listLive(sessionId: string): SessionTokenRecord[] {
    return this.store.listSessionTokens(sessionId).filter((token) => this.isLive(token));
  }

  getLive(sessionId: string, tokenId: string): SessionTokenRecord | undefined {
    const token = this.store.getSessionToken(tokenId);
    return token && token.sessionId === sessionId && this.isLive(token) ? token : undefined;
  }

  /** Revokes by token id. The secret is accepted as well for older clients. */
  revoke(sessionId: string, idOrSecret: string): boolean {
    const token =
      this.store.getSessionToken(idOrSecret) ?? this.store.getSessionTokenByHash(sha256(idOrSecret));
    if (!token || token.sessionId !== sessionId || token.revokedAt) return false;
    this.store.revokeSessionToken(token.id);
    return true;
  }
}

export function tokenMetadata(token: SessionTokenRecord): Record<string, unknown> {
  return {
    id: token.id,
    scope: token.scope,
    created_at: token.createdAt,
    expires_at: token.expiresAt,
    ...(token.allowedIps ? { allowed_ips: token.allowedIps } : {}),
    ...(token.singleUse ? { single_use: true } : {}),
  };
}
