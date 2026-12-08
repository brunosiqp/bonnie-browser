import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signHmac, verifyHmac } from './hmac.js';

const SECRET = 'synthetic-webhook-secret';
const BODY = '{"event":"ping","id":1}';
const T = 1_800_000_000;

describe('signHmac', () => {
  it('produces t=<unix>,v1=<hex> over `${t}.${body}`', () => {
    const header = signHmac(SECRET, BODY, { timestamp: T });
    const expected = createHmac('sha256', SECRET).update(`${T}.${BODY}`).digest('hex');
    expect(header).toBe(`t=${T},v1=${expected}`);
  });

  it('uses the current time by default', () => {
    const header = signHmac(SECRET, BODY);
    const t = Number(/^t=(\d+),v1=[0-9a-f]{64}$/.exec(header)?.[1]);
    expect(Math.abs(t - Date.now() / 1000)).toBeLessThan(5);
    expect(verifyHmac(SECRET, BODY, header)).toBe(true);
  });
});

describe('verifyHmac', () => {
  const header = signHmac(SECRET, BODY, { timestamp: T });

  it('accepts a valid signature inside the tolerance', () => {
    expect(verifyHmac(SECRET, BODY, header, { now: T })).toBe(true);
    expect(verifyHmac(SECRET, BODY, header, { now: T + 300 })).toBe(true);
    expect(verifyHmac(SECRET, BODY, header, { now: T - 300 })).toBe(true);
    expect(verifyHmac(SECRET, Buffer.from(BODY), header, { now: T })).toBe(true);
  });

  it('rejects replays outside the tolerance', () => {
    expect(verifyHmac(SECRET, BODY, header, { now: T + 301 })).toBe(false);
    expect(verifyHmac(SECRET, BODY, header, { now: T - 301 })).toBe(false);
    expect(verifyHmac(SECRET, BODY, header, { now: T + 30, toleranceSeconds: 10 })).toBe(false);
    expect(verifyHmac(SECRET, BODY, header, { now: T + 3000, toleranceSeconds: 3600 })).toBe(true);
  });

  it('rejects a wrong secret, body or timestamp', () => {
    expect(verifyHmac('other-secret', BODY, header, { now: T })).toBe(false);
    expect(verifyHmac(SECRET, `${BODY} `, header, { now: T })).toBe(false);
    const moved = header.replace(`t=${T}`, `t=${T + 1}`);
    expect(verifyHmac(SECRET, BODY, moved, { now: T })).toBe(false);
  });

  it('rejects malformed headers', () => {
    const hex = header.split('v1=')[1]!;
    for (const bad of ['', 'garbage', `t=${T}`, `v1=${hex}`, `t=abc,v1=${hex}`, `t=${T},v1=zz`, `t=${T},v1=${hex.slice(2)}`]) {
      expect(verifyHmac(SECRET, BODY, bad, { now: T })).toBe(false);
    }
  });

  it('accepts any matching v1 entry', () => {
    const hex = header.split('v1=')[1]!;
    expect(verifyHmac(SECRET, BODY, `t=${T}, v1=${'0'.repeat(64)}, v1=${hex.toUpperCase()}`, { now: T })).toBe(true);
  });
});
