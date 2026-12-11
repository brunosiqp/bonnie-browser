import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../store/store.js';
import { sha256 } from '../util/ids.js';
import {
  API_SCOPES,
  ApiKeyService,
  GRANTABLE_SCOPES,
  LEGACY_SCOPES,
  extractApiKey,
  hasScope,
  parseCompatHeaders,
  requireScope,
} from './auth.js';
import { RateLimiter } from './rate-limit.js';

describe('extractApiKey', () => {
  it('reads the primary header', () => {
    expect(extractApiKey({ 'bonnie-api-key': 'abc' })).toBe('abc');
  });

  it('reads a bearer token', () => {
    expect(extractApiKey({ authorization: 'Bearer  xyz ' })).toBe('xyz');
    expect(extractApiKey({ authorization: 'bearer xyz' })).toBe('xyz');
  });

  it('ignores other authorization schemes', () => {
    expect(extractApiKey({ authorization: 'Basic dXNlcjpwYXNz' })).toBeNull();
  });

  it('prefers the primary header over the others', () => {
    expect(extractApiKey({ 'bonnie-api-key': 'a', authorization: 'Bearer b', 'x-legacy-key': 'c' }, ['x-legacy-key'])).toBe('a');
  });

  it('only reads compatibility headers that were configured', () => {
    expect(extractApiKey({ 'x-legacy-key': 'c' })).toBeNull();
    expect(extractApiKey({ 'x-legacy-key': 'c' }, ['x-legacy-key'])).toBe('c');
  });

  it('always reads anchor-api-key, after the primary header and the bearer token', () => {
    expect(extractApiKey({ 'anchor-api-key': ' d ' })).toBe('d');
    expect(extractApiKey({ 'anchor-api-key': 'd' }, ['x-legacy-key'])).toBe('d');
    expect(extractApiKey({ 'anchor-api-key': 'd', 'x-legacy-key': 'c' }, ['x-legacy-key'])).toBe('d');
    expect(extractApiKey({ 'anchor-api-key': 'd', authorization: 'Bearer b' })).toBe('b');
    expect(extractApiKey({ 'anchor-api-key': 'd', 'bonnie-api-key': 'a' })).toBe('a');
    expect(extractApiKey({ 'anchor-api-key': '' })).toBeNull();
  });
});

describe('parseCompatHeaders', () => {
  it('splits, trims, lower-cases and drops invalid names', () => {
    expect(parseCompatHeaders(' X-Legacy-Key , other-key,, bad name ,')).toEqual(['x-legacy-key', 'other-key']);
    expect(parseCompatHeaders(undefined)).toEqual([]);
  });
});

describe('hasScope', () => {
  it('matches exact scopes, group wildcards and the global wildcard', () => {
    expect(hasScope(['sessions:read'], 'sessions:read')).toBe(true);
    expect(hasScope(['sessions:read'], 'sessions:write')).toBe(false);
    expect(hasScope(['sessions:*'], 'sessions:cdp')).toBe(true);
    expect(hasScope(['sessions:*'], 'profiles:read')).toBe(false);
    expect(hasScope(['*'], 'tools:use')).toBe(true);
    expect(hasScope([], 'tools:use')).toBe(false);
  });

  it('orders the session access levels: cdp includes interact, interact includes view', () => {
    const levels = ['sessions:view', 'sessions:interact', 'sessions:cdp'];
    levels.forEach((held, heldIndex) => {
      levels.forEach((required, requiredIndex) => {
        expect(hasScope([held], required), `${held} -> ${required}`).toBe(heldIndex >= requiredIndex);
      });
    });
    // The levels are about a running session; they say nothing about listing or creating sessions.
    for (const held of levels) {
      expect(hasScope([held], 'sessions:read')).toBe(false);
      expect(hasScope([held], 'sessions:write')).toBe(false);
    }
    expect(hasScope(['sessions:read', 'sessions:write'], 'sessions:view')).toBe(false);
  });

  it('keeps sessions:control working as an umbrella over the three levels', () => {
    for (const required of ['sessions:view', 'sessions:interact', 'sessions:cdp', 'sessions:control']) {
      expect(hasScope(['sessions:control'], required), required).toBe(true);
    }
    expect(hasScope(['sessions:control'], 'sessions:read')).toBe(false);
    expect(hasScope(['sessions:control'], 'sessions:write')).toBe(false);
    expect(hasScope(['sessions:control'], 'tools:use')).toBe(false);
    // The new names do not add up to the old one.
    expect(hasScope(['sessions:cdp'], 'sessions:control')).toBe(false);
    expect(LEGACY_SCOPES).toEqual(['sessions:control']);
    expect(API_SCOPES).not.toContain('sessions:control');
    expect(GRANTABLE_SCOPES).toEqual([...API_SCOPES, 'sessions:control']);
  });

  it('shares the rule between the route check and requireScope', () => {
    expect(() => requireScope({ scopes: ['sessions:control'] }, 'sessions:cdp')).not.toThrow();
    expect(() => requireScope({ scopes: ['sessions:interact'] }, 'sessions:view')).not.toThrow();
    expect(() => requireScope({ scopes: ['sessions:interact'] }, 'sessions:cdp')).toThrow('The API key does not grant sessions:cdp.');
    expect(() => requireScope(null, 'sessions:view')).toThrow('Missing or invalid API key.');
  });
});

describe('ApiKeyService', () => {
  const dirs: string[] = [];
  const stores: Store[] = [];
  const open = (): Store => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bonnie-auth-'));
    dirs.push(dir);
    const store = new Store(dir);
    stores.push(store);
    return store;
  };
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('generates the initial key once, writes it to the data directory and stores only its hash', () => {
    const store = open();
    const service = new ApiKeyService(store, { compatHeaders: [] });
    const key = service.ensurePrimaryKey();
    expect(key).toMatch(/^bk_[A-Za-z0-9_-]{40,}$/);
    expect(readFileSync(store.paths.apiKeyFile, 'utf8').trim()).toBe(key);

    const records = store.listApiKeys();
    expect(records).toHaveLength(1);
    expect(records[0]?.keyHash).toBe(sha256(key));
    expect(JSON.stringify(records)).not.toContain(key);
    expect(readFileSync(store.paths.database).includes(Buffer.from(key))).toBe(false);

    // A second start reuses the same key.
    expect(new ApiKeyService(store, { compatHeaders: [] }).ensurePrimaryKey()).toBe(key);
    expect(store.listApiKeys()).toHaveLength(1);
  });

  it('authenticates configured keys and rejects unknown or revoked ones', () => {
    const store = open();
    const service = new ApiKeyService(store, { compatHeaders: ['x-legacy-key'] });
    expect(service.ensurePrimaryKey(['first-key', { key: 'second-key', name: 'reader', scopes: ['sessions:read'] }])).toBe('first-key');

    expect(service.authenticate('first-key')?.scopes).toEqual(['*']);
    expect(service.authenticateHeaders({ 'x-legacy-key': 'second-key' })?.name).toBe('reader');
    expect(service.authenticate('nope')).toBeNull();
    expect(service.authenticate(undefined)).toBeNull();

    const reader = service.authenticate('second-key');
    expect(store.revokeApiKey(reader?.id ?? '')).toBe(true);
    expect(service.authenticate('second-key')).toBeNull();
  });
});

describe('RateLimiter', () => {
  it('blocks once the window is full and recovers in the next window', () => {
    let now = 1_000_000;
    const limiter = new RateLimiter('test', 2, 60_000, () => now);
    expect(limiter.take('k').allowed).toBe(true);
    expect(limiter.take('k')).toMatchObject({ allowed: true, remaining: 0 });
    const blocked = limiter.take('k');
    expect(blocked.allowed).toBe(false);
    expect(blocked.resetSeconds).toBe(60);
    expect(limiter.take('other').allowed).toBe(true);
    now += 60_000;
    expect(limiter.take('k').allowed).toBe(true);
    expect(limiter.headers(blocked).RateLimit).toBe('"test"; r=0; t=60');
  });
});
