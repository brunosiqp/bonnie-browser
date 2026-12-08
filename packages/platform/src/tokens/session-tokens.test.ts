import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../store/store.js';
import { sha256 } from '../util/ids.js';
import { SessionTokenService, isAddressAllowed, normalizeAddress, parseAllowedIps } from './session-tokens.js';

describe('SessionTokenService', () => {
  let dir: string;
  let store: Store;
  let tokens: SessionTokenService;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bonnie-tokens-'));
    store = new Store(dir);
    tokens = new SessionTokenService(store);
  });
  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores only the hash of the secret', () => {
    const { secret, record } = tokens.mint('s1', 'cdp');
    expect(record.id).toMatch(/^tok_/);
    expect(record.tokenHash).toBe(sha256(secret));
    expect(JSON.stringify(store.listSessionTokens('s1'))).not.toContain(secret);
    expect(readFileSync(store.paths.database).includes(Buffer.from(secret))).toBe(false);
  });

  it('enforces the scope', () => {
    const readOnly = tokens.mint('s1', 'live_view_read_only');
    expect(tokens.verify(readOnly.secret, { scopes: ['live_view', 'live_view_read_only'], consume: true }).ok).toBe(true);
    const asCdp = tokens.verify(readOnly.secret, { scopes: ['cdp'], consume: true });
    expect(asCdp).toMatchObject({ ok: false, status: 403 });
  });

  it('binds a token to its session', () => {
    const { secret } = tokens.mint('s1', 'cdp');
    expect(tokens.verify(secret, { sessionId: 's1', scopes: ['cdp'], consume: true }).ok).toBe(true);
    expect(tokens.verify(secret, { sessionId: 's2', scopes: ['cdp'], consume: true })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it('rejects unknown and missing secrets', () => {
    expect(tokens.verify('st_nope', { scopes: ['cdp'], consume: true })).toMatchObject({ ok: false, status: 401 });
    expect(tokens.verify(null, { scopes: ['cdp'], consume: true })).toMatchObject({ ok: false, status: 401 });
  });

  it('expires', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { secret, record } = tokens.mint('s1', 'cdp', { expiresInSeconds: 60 });
    expect(record.expiresAt).toBe('2026-01-01T00:01:00.000Z');
    expect(tokens.verify(secret, { scopes: ['cdp'], consume: true }).ok).toBe(true);
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'));
    expect(tokens.verify(secret, { scopes: ['cdp'], consume: true })).toMatchObject({ ok: false, status: 401 });
    expect(tokens.listLive('s1')).toHaveLength(0);
  });

  it('lets a single-use token through exactly once', () => {
    const { secret, record } = tokens.mint('s1', 'live_view', { singleUse: true });
    const options = { scopes: ['live_view'] as const, consume: true };
    // Checking without consuming (serving the page) does not spend it.
    expect(tokens.verify(secret, { ...options, consume: false }).ok).toBe(true);
    expect(tokens.verify(secret, { ...options, consume: false }).ok).toBe(true);
    expect(tokens.verify(secret, options).ok).toBe(true);
    expect(tokens.verify(secret, options)).toMatchObject({ ok: false, status: 401 });
    expect(tokens.verify(secret, { ...options, consume: false })).toMatchObject({ ok: false, status: 401 });
    expect(tokens.getLive('s1', record.id)).toBeUndefined();
  });

  it('can be revoked by id, by secret, and all at once for a session', () => {
    const first = tokens.mint('s1', 'cdp');
    const second = tokens.mint('s1', 'live_view');
    const third = tokens.mint('s1', 'live_view_read_only');
    expect(tokens.listLive('s1').map((token) => token.id)).toEqual([first.record.id, second.record.id, third.record.id]);

    expect(tokens.revoke('other-session', first.record.id)).toBe(false);
    expect(tokens.revoke('s1', first.record.id)).toBe(true);
    expect(tokens.revoke('s1', first.record.id)).toBe(false);
    expect(tokens.verify(first.secret, { scopes: ['cdp'], consume: true }).ok).toBe(false);

    expect(tokens.revoke('s1', second.secret)).toBe(true);
    expect(tokens.listLive('s1').map((token) => token.id)).toEqual([third.record.id]);

    store.revokeSessionTokens('s1');
    expect(tokens.verify(third.secret, { scopes: ['live_view_read_only'], consume: true }).ok).toBe(false);
  });

  it('restricts by client address when asked to', () => {
    const { secret } = tokens.mint('s1', 'cdp', { allowedIps: ['127.0.0.1', '10.1.0.0/16'] });
    const check = (remoteAddress: string) => tokens.verify(secret, { scopes: ['cdp'], consume: true, remoteAddress });
    expect(check('127.0.0.1').ok).toBe(true);
    expect(check('::ffff:127.0.0.1').ok).toBe(true);
    expect(check('10.1.2.3').ok).toBe(true);
    expect(check('10.2.0.1')).toMatchObject({ ok: false, status: 403 });
    expect(() => tokens.mint('s1', 'cdp', { allowedIps: ['not-an-ip'] })).toThrow(/not an IP address/);
  });
});

describe('address helpers', () => {
  it('normalizes IPv4-mapped addresses', () => {
    expect(normalizeAddress('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(normalizeAddress('::1')).toBe('::1');
    expect(normalizeAddress(undefined)).toBe('');
  });

  it('validates entries and matches ranges', () => {
    expect(() => parseAllowedIps(['192.0.2.0/33'])).toThrow();
    expect(() => parseAllowedIps(['192.0.2.1/24/1'])).toThrow();
    expect(isAddressAllowed(['2001:db8::/32'], '2001:db8::1')).toBe(true);
    expect(isAddressAllowed(['2001:db8::/32'], '2001:db9::1')).toBe(false);
    expect(isAddressAllowed(['192.0.2.1'], 'garbage')).toBe(false);
  });
});
