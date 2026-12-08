import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor } from './redactor.js';
import { SecretScope } from './secrets.js';

const CANARY = 'canary-7f3a9c!/+value=42';

function makeRedactor(): Redactor {
  const scope = new SecretScope();
  scope.register({ name: 'CANARY', value: CANARY, domains: ['example.com'] });
  return new Redactor({ scope });
}

describe('Redactor', () => {
  it('never lets a registered secret reach serialized output', () => {
    const redactor = makeRedactor();
    const circular: Record<string, unknown> = { note: `inside ${CANARY}` };
    circular.self = circular;
    const input = {
      plain: CANARY,
      embedded: `prefix ${CANARY} suffix`,
      url: `https://example.com/cb?code=${encodeURIComponent(CANARY)}`,
      basic: `Basic ${Buffer.from(`user:${CANARY}`).toString('base64')}`,
      encoded: Buffer.from(CANARY).toString('base64'),
      nested: { list: [CANARY, { deep: [`x${CANARY}y`] }], map: new Map([[CANARY, CANARY]]), set: new Set([CANARY]) },
      [CANARY]: 'value under a secret key',
      error: new Error(`failed with ${CANARY}`, { cause: { detail: CANARY } }),
      circular,
      bytes: Buffer.from(CANARY),
      json: JSON.stringify({ a: CANARY }),
    };
    const output = JSON.stringify(redactor.redact(input));
    expect(output).not.toContain(CANARY);
    expect(output).not.toContain(encodeURIComponent(CANARY));
    expect(output).not.toContain(Buffer.from(CANARY).toString('base64'));
    expect(output).toContain('<secret>CANARY</secret>');
    // The input is left untouched.
    expect(input.plain).toBe(CANARY);
    expect(input.nested.list[0]).toBe(CANARY);
  });

  it('hides values under sensitive keys', () => {
    const redactor = new Redactor();
    const out = redactor.redact({
      username: 'bob',
      password: 'p1',
      newPassword: 'p2',
      client_secret: 's',
      accessToken: 't',
      headers: { Authorization: 'anything', Cookie: 'sid=1', 'Set-Cookie': ['a=1'], 'X-Api-Key': 'k', apikey: 'k2' },
      'api-key': 'k3',
      empty: { password: '' },
      count: 3,
    }) as Record<string, any>;
    expect(out.username).toBe('bob');
    expect(out.password).toBe(REDACTED);
    expect(out.newPassword).toBe(REDACTED);
    expect(out.client_secret).toBe(REDACTED);
    expect(out.accessToken).toBe(REDACTED);
    expect(out.headers).toEqual({
      Authorization: REDACTED,
      Cookie: REDACTED,
      'Set-Cookie': REDACTED,
      'X-Api-Key': REDACTED,
      apikey: REDACTED,
    });
    expect(out['api-key']).toBe(REDACTED);
    expect(out.empty.password).toBe('');
    expect(out.count).toBe(3);
  });

  it('masks common credential patterns in free text', () => {
    const redactor = new Redactor();
    expect(redactor.redact('GET / with Bearer abc.DEF-123_xyz ok')).toBe(`GET / with Bearer ${REDACTED} ok`);
    expect(redactor.redact('auth: basic dXNlcjpwYXNz')).toBe(`auth: basic ${REDACTED}`);
    expect(redactor.redact('open https://bob:hunter2@example.com/path now')).toBe(
      `open https://${REDACTED}@example.com/path now`,
    );
    expect(redactor.redact('https://example.com/cb?state=1&access_token=abc123&x=2#f')).toBe(
      `https://example.com/cb?state=1&access_token=${REDACTED}&x=2#f`,
    );
    expect(redactor.redact('https://example.com/a:b@c')).toBe('https://example.com/a:b@c');
  });

  it('supports extra secrets and extra sensitive keys', () => {
    const redactor = new Redactor({ sensitiveKeys: ['pin-code'] });
    redactor.addSecret('synthetic-raw-value');
    redactor.addSecret('synthetic-named-value', 'NAMED');
    expect(redactor.redact({ pinCode: '1234', text: 'a synthetic-raw-value b synthetic-named-value' })).toEqual({
      pinCode: REDACTED,
      text: `a ${REDACTED} b <secret>NAMED</secret>`,
    });
  });

  it('passes through primitives and handles special values', () => {
    const redactor = new Redactor();
    expect(redactor.redact(42)).toBe(42);
    expect(redactor.redact(null)).toBeNull();
    expect(redactor.redact(undefined)).toBeUndefined();
    expect(redactor.redact(true)).toBe(true);
    expect(redactor.redact(10n)).toBe('10');
    const shared = { a: 1 };
    expect(redactor.redact({ x: shared, y: shared })).toEqual({ x: { a: 1 }, y: { a: 1 } });
    const loop: any = {};
    loop.loop = loop;
    expect(redactor.redact(loop)).toEqual({ loop: '[Circular]' });
  });
});
