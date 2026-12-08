import { describe, expect, it } from 'vitest';
import { SecretAccessError, SecretScope, hostMatchesDomain } from './secrets.js';

function scope(): SecretScope {
  const s = new SecretScope();
  s.register({ name: 'SHOP_PASSWORD', value: 'synthetic-shop-pass', domains: ['example.com'] });
  s.register({ name: 'API_KEY', value: 'synthetic-api-key-123', domains: ['api.example.org', '*.example.net'] });
  s.register({ name: 'ANYWHERE', value: 'synthetic-unbound' });
  return s;
}

describe('hostMatchesDomain', () => {
  it('matches the domain and its subdomains only', () => {
    expect(hostMatchesDomain('example.com', 'example.com')).toBe(true);
    expect(hostMatchesDomain('login.example.com', 'example.com')).toBe(true);
    expect(hostMatchesDomain('LOGIN.Example.COM.', 'example.com')).toBe(true);
    expect(hostMatchesDomain('evil-example.com', 'example.com')).toBe(false);
    expect(hostMatchesDomain('example.com.evil.test', 'example.com')).toBe(false);
    expect(hostMatchesDomain('com', 'example.com')).toBe(false);
    expect(hostMatchesDomain('example.com', '')).toBe(false);
  });
});

describe('SecretScope.resolve', () => {
  it('substitutes placeholders on allowed hosts', () => {
    const s = scope();
    expect(s.resolve('pw=<secret>SHOP_PASSWORD</secret>', 'https://example.com/login')).toBe('pw=synthetic-shop-pass');
    expect(s.resolve('<secret>SHOP_PASSWORD</secret>', 'https://accounts.example.com/')).toBe('synthetic-shop-pass');
    expect(s.resolve('<secret>API_KEY</secret>', 'https://eu.example.net/v1')).toBe('synthetic-api-key-123');
    expect(s.resolve('<secret>ANYWHERE</secret>', 'https://whatever.test/')).toBe('synthetic-unbound');
    expect(s.resolve('no placeholders', 'https://evil.test/')).toBe('no placeholders');
  });

  it('refuses lookalike and unrelated hosts', () => {
    const s = scope();
    const text = '<secret>SHOP_PASSWORD</secret>';
    expect(() => s.resolve(text, 'https://evil-example.com/')).toThrow(SecretAccessError);
    expect(() => s.resolve(text, 'https://example.com.evil.test/')).toThrow(SecretAccessError);
    expect(() => s.resolve(text, 'https://evil.test/?next=example.com')).toThrow(SecretAccessError);
    expect(() => s.resolve(text, 'https://example.com@evil.test/')).toThrow(SecretAccessError);
    expect(() => s.resolve(text, 'not a url')).toThrow(SecretAccessError);
    expect(() => s.resolve('<secret>API_KEY</secret>', 'https://example.org/')).toThrow(SecretAccessError);
  });

  it('fails as a whole when any placeholder is not allowed', () => {
    const s = scope();
    expect(() => s.resolve('<secret>ANYWHERE</secret> <secret>SHOP_PASSWORD</secret>', 'https://evil.test/')).toThrow(
      /SHOP_PASSWORD/,
    );
  });

  it('throws for unknown names and never resolves an empty domain list', () => {
    const s = scope();
    s.register({ name: 'LOCKED', value: 'synthetic-locked', domains: [] });
    expect(() => s.resolve('<secret>NOPE</secret>', 'https://example.com/')).toThrow(SecretAccessError);
    expect(() => s.resolve('<secret>LOCKED</secret>', 'https://example.com/')).toThrow(SecretAccessError);
  });

  it('does not leak the value in the error', () => {
    const s = scope();
    try {
      s.resolve('<secret>SHOP_PASSWORD</secret>', 'https://evil.test/');
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('synthetic-shop-pass');
      expect((err as SecretAccessError).secretName).toBe('SHOP_PASSWORD');
    }
  });
});

describe('SecretScope.mask', () => {
  it('replaces every occurrence of every value', () => {
    const s = scope();
    const masked = s.mask('a synthetic-shop-pass b synthetic-api-key-123 c synthetic-shop-pass');
    expect(masked).toBe('a <secret>SHOP_PASSWORD</secret> b <secret>API_KEY</secret> c <secret>SHOP_PASSWORD</secret>');
  });

  it('prefers the longest value and never rewrites its own placeholders', () => {
    const s = new SecretScope();
    s.register({ name: 'SHORT', value: 'secret' });
    s.register({ name: 'LONG', value: 'secret-extended' });
    expect(s.mask('x secret-extended y secret z')).toBe('x <secret>LONG</secret> y <secret>SHORT</secret> z');
  });

  it('round-trips with resolve', () => {
    const s = scope();
    const original = 'user=bob&pw=synthetic-shop-pass';
    expect(s.resolve(s.mask(original), 'https://example.com/')).toBe(original);
  });
});

describe('SecretScope.register', () => {
  it('validates input and supports removal', () => {
    const s = new SecretScope();
    expect(() => s.register({ name: 'bad name', value: 'x' })).toThrow();
    expect(() => s.register({ name: 'EMPTY', value: '' })).toThrow();
    s.register({ name: 'A', value: 'synthetic-a' });
    expect(s.names()).toEqual(['A']);
    expect(s.unregister('A')).toBe(true);
    expect(s.mask('synthetic-a')).toBe('synthetic-a');
  });
});
