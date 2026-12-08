import { describe, expect, it } from 'vitest';
import { checkRequestOrigin, isHostAllowed, isOriginAllowed, parseHostHeader } from './guards.js';

const policy = { allowedHosts: [], allowedOrigins: [] };

describe('Host validation', () => {
  it('accepts loopback names with or without a port', () => {
    for (const host of ['127.0.0.1', '127.0.0.1:4780', 'localhost:4780', 'LOCALHOST', '[::1]:4780', '[::1]']) {
      expect(isHostAllowed(host, policy), host).toBe(true);
    }
  });

  it('rejects everything else, including rebinding and look-alike names', () => {
    for (const host of [
      undefined,
      '',
      'evil.example',
      'evil.example:4780',
      '127.0.0.1.evil.example',
      'localhost.evil.example',
      '127.0.0.2',
      '192.168.1.10:4780',
      '127.0.0.1:4780@evil.example',
      'evil.example/127.0.0.1',
      '[::1',
      '127.0.0.1:abc',
    ]) {
      expect(isHostAllowed(host, policy), String(host)).toBe(false);
    }
  });

  it('accepts extra hosts only when configured', () => {
    expect(isHostAllowed('bonnie.internal:8080', { allowedHosts: ['bonnie.internal'], allowedOrigins: [] })).toBe(true);
    expect(isHostAllowed('other.internal:8080', { allowedHosts: ['bonnie.internal'], allowedOrigins: [] })).toBe(false);
  });

  it('parses host and port', () => {
    expect(parseHostHeader('Example.com:80')).toEqual({ hostname: 'example.com', port: '80' });
    expect(parseHostHeader('[::1]:9')).toEqual({ hostname: '[::1]', port: '9' });
    expect(parseHostHeader('a:b:c')).toBeNull();
  });
});

describe('Origin validation', () => {
  it('lets requests without an Origin through', () => {
    expect(isOriginAllowed(undefined, '127.0.0.1:4780', policy)).toBe(true);
  });

  it('accepts the platform itself and rejects other sites', () => {
    expect(isOriginAllowed('http://127.0.0.1:4780', '127.0.0.1:4780', policy)).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:9999', '127.0.0.1:4780', policy)).toBe(false);
    expect(isOriginAllowed('http://localhost:4780', '127.0.0.1:4780', policy)).toBe(false);
    expect(isOriginAllowed('https://evil.example', '127.0.0.1:4780', policy)).toBe(false);
    expect(isOriginAllowed('null', '127.0.0.1:4780', policy)).toBe(false);
  });

  it('accepts origins on the allow list', () => {
    const allow = { allowedHosts: [], allowedOrigins: ['https://app.example/'] };
    expect(isOriginAllowed('https://app.example', '127.0.0.1:4780', allow)).toBe(true);
    expect(isOriginAllowed('https://app.example.evil.test', '127.0.0.1:4780', allow)).toBe(false);
  });

  it('reports which check failed', () => {
    expect(checkRequestOrigin({ host: 'evil.example' }, policy)).toEqual({ ok: false, message: 'Host not allowed.' });
    expect(checkRequestOrigin({ host: '127.0.0.1:1', origin: 'https://evil.example' }, policy)).toEqual({
      ok: false,
      message: 'Origin not allowed.',
    });
    expect(checkRequestOrigin({ host: '127.0.0.1:1' }, policy)).toEqual({ ok: true });
  });
});
