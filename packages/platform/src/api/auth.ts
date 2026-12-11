import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { ApiError } from '../errors.js';
import type { ApiKeyRecord, Store } from '../store/store.js';
import { newId, newSecret, sha256 } from '../util/ids.js';
import { RESOURCE_SCOPES } from '../resources/scopes.js';

export const PRIMARY_KEY_HEADER = 'bonnie-api-key';

/** Header names always accepted as the API key, besides the primary one and the configured ones. */
export const BUILTIN_KEY_HEADER_ALIASES = ['anchor-api-key'] as const;

/**
 * Scopes a route can require and an API key can carry. `*` grants everything;
 * `group:*` grants a whole group.
 *
 * Access to a running session comes in three levels, each including the one
 * before it: `sessions:view` (see what the session shows), `sessions:interact`
 * (drive it through the control routes) and `sessions:cdp` (a DevTools
 * Protocol connection or arbitrary code, which is full control of the session).
 */
export const API_SCOPES = [
  'system:read',
  'sessions:read',
  'sessions:write',
  'sessions:view',
  'sessions:interact',
  'sessions:cdp',
  'recordings:read',
  'recordings:write',
  'profiles:read',
  'profiles:write',
  'tools:use',
  ...RESOURCE_SCOPES,
  'identities:read',
  'identities:write',
  'agent:use',
  'tasks:read',
  'tasks:write',
  'tasks:run',
  'llm:read',
  'llm:write',
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export interface ApiKeyInput {
  key: string;
  name?: string;
  scopes?: string[];
}

/**
 * Scopes older keys may still carry. They are honoured, and can still be asked
 * for when pairing an agent, but no route declares them.
 */
export const LEGACY_SCOPES = ['sessions:control'] as const;

/** Every scope name a key may be issued with. */
export const GRANTABLE_SCOPES: readonly string[] = [...API_SCOPES, ...LEGACY_SCOPES];

/** What holding a scope grants besides itself. */
const IMPLIED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  'sessions:interact': ['sessions:view'],
  'sessions:cdp': ['sessions:interact', 'sessions:view'],
  // The single session scope of 1.0.0: an umbrella over the three levels.
  'sessions:control': ['sessions:cdp', 'sessions:interact', 'sessions:view'],
};

/** True when one held scope is, or includes, the required one. */
export function scopeImplies(held: string, required: string): boolean {
  if (held === '*' || held === required) return true;
  if (held === `${required.split(':')[0]}:*`) return true;
  return IMPLIED_SCOPES[held]?.includes(required) ?? false;
}

export function hasScope(granted: readonly string[], required: string): boolean {
  return granted.some((held) => scopeImplies(held, required));
}

/** For routes that need a second scope depending on what the request asks for. */
export function requireScope(key: { scopes: readonly string[] } | null, required: ApiScope): void {
  if (!key) throw ApiError.unauthorized('Missing or invalid API key.');
  if (!hasScope(key.scopes, required)) throw ApiError.forbidden(`The API key does not grant ${required}.`);
}

/** Header names from `BONNIE_COMPAT_KEY_HEADERS` (comma separated), lower-cased. */
export function parseCompatHeaders(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name));
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Reads the API key from a request: `bonnie-api-key`, then
 * `Authorization: Bearer`, then the built-in aliases, then any configured
 * compatibility header.
 */
export function extractApiKey(headers: IncomingHttpHeaders, compatHeaders: readonly string[] = []): string | null {
  const direct = single(headers[PRIMARY_KEY_HEADER])?.trim();
  if (direct) return direct;
  const authorization = single(headers.authorization);
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1].trim();
  }
  for (const name of [...BUILTIN_KEY_HEADER_ALIASES, ...compatHeaders]) {
    const value = single(headers[name])?.trim();
    if (value) return value;
  }
  return null;
}

export class ApiKeyService {
  readonly compatHeaders: string[];

  constructor(
    private readonly store: Store,
    options: { compatHeaders?: string[] } = {},
  ) {
    this.compatHeaders = options.compatHeaders ?? parseCompatHeaders(process.env['BONNIE_COMPAT_KEY_HEADERS']);
  }

  /** Registers a key. Only its SHA-256 hash and a short prefix are stored. */
  register(input: ApiKeyInput): ApiKeyRecord {
    const hash = sha256(input.key);
    const existing = this.store.getApiKeyByHash(hash);
    if (existing) {
      if (input.scopes) this.store.updateApiKeyScopes(existing.id, input.scopes);
      return this.store.getApiKeyByHash(hash) as ApiKeyRecord;
    }
    return this.store.insertApiKey({
      id: `key_${newId()}`,
      name: input.name ?? 'default',
      keyHash: hash,
      keyPrefix: input.key.slice(0, 6),
      scopes: input.scopes ?? ['*'],
    });
  }

  create(name: string, scopes: string[] = ['*']): { record: ApiKeyRecord; key: string } {
    const key = newSecret('bk_');
    return { record: this.register({ key, name, scopes }), key };
  }

  /**
   * Makes sure at least one key exists and returns the primary key in clear
   * text when it is known. Configured keys win; otherwise the key stored in
   * `<dataDir>/api-key` is used, and created on first start.
   */
  ensurePrimaryKey(configured: Array<string | ApiKeyInput> = []): string {
    if (configured.length > 0) {
      const inputs = configured.map((entry) => (typeof entry === 'string' ? { key: entry } : entry));
      for (const input of inputs) this.register(input);
      return (inputs[0] as ApiKeyInput).key;
    }
    const file = this.store.paths.apiKeyFile;
    if (existsSync(file)) {
      const key = readFileSync(file, 'utf8').trim();
      if (key) {
        this.register({ key, name: 'initial' });
        return key;
      }
    }
    const key = newSecret('bk_');
    writeFileSync(file, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      // Not supported on every file system.
    }
    this.register({ key, name: 'initial' });
    return key;
  }

  authenticate(key: string | null | undefined): ApiKeyRecord | null {
    if (!key) return null;
    const record = this.store.getApiKeyByHash(sha256(key));
    if (!record || record.revokedAt) return null;
    return record;
  }

  authenticateHeaders(headers: IncomingHttpHeaders): ApiKeyRecord | null {
    return this.authenticate(extractApiKey(headers, this.compatHeaders));
  }
}
