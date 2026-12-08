import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signWebhookPayload, verifyWebhookSignature, verifyWebhookSignatureAsync } from './index.js';

const SECRET = 'whsec_test_secret';
const BODY = JSON.stringify({ event_type: 'session.ready', data: { session_id: 'abc' } });
const T = 1_800_000_000;

function header(timestamp: number, body: string, secret = SECRET): string {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

describe('verifyWebhookSignature', () => {
  it('accepts a valid signature inside the tolerance window', () => {
    expect(verifyWebhookSignature(SECRET, BODY, header(T, BODY), 300, T + 10)).toBe(true);
    expect(verifyWebhookSignature(SECRET, Buffer.from(BODY), header(T, BODY), 300, T - 299)).toBe(true);
  });

  it('matches the header built by signWebhookPayload', () => {
    expect(signWebhookPayload(SECRET, BODY, T)).toBe(header(T, BODY));
    expect(verifyWebhookSignature(SECRET, BODY, signWebhookPayload(SECRET, BODY))).toBe(true);
  });

  it('rejects a tampered body, a wrong secret and a stale timestamp', () => {
    expect(verifyWebhookSignature(SECRET, `${BODY} `, header(T, BODY), 300, T)).toBe(false);
    expect(verifyWebhookSignature('other', BODY, header(T, BODY), 300, T)).toBe(false);
    expect(verifyWebhookSignature(SECRET, BODY, header(T, BODY), 300, T + 301)).toBe(false);
    expect(verifyWebhookSignature(SECRET, BODY, header(T, BODY), 1000, T + 301)).toBe(true);
  });

  it('rejects malformed headers', () => {
    for (const bad of ['', 'v1=abc', `t=${T}`, `t=${T},v1=zz`, `t=abc,v1=${'a'.repeat(64)}`, null, undefined]) {
      expect(verifyWebhookSignature(SECRET, BODY, bad, 300, T)).toBe(false);
    }
  });

  it('accepts any of several v1 values, as during a secret rotation', () => {
    const current = header(T, BODY);
    const old = header(T, BODY, 'old-secret').split(',')[1];
    expect(verifyWebhookSignature(SECRET, BODY, `${current.split(',')[0]},${old},${current.split(',')[1]}`, 300, T)).toBe(true);
  });

  it('gives the same answers through WebCrypto', async () => {
    expect(await verifyWebhookSignatureAsync(SECRET, BODY, header(T, BODY), 300, T)).toBe(true);
    expect(await verifyWebhookSignatureAsync(SECRET, new TextEncoder().encode(BODY), header(T, BODY), 300, T)).toBe(true);
    expect(await verifyWebhookSignatureAsync(SECRET, BODY, header(T, `${BODY}x`), 300, T)).toBe(false);
    expect(await verifyWebhookSignatureAsync(SECRET, BODY, header(T, BODY), 300, T + 1000)).toBe(false);
    expect(await verifyWebhookSignatureAsync(SECRET, BODY, 'garbage', 300, T)).toBe(false);
  });
});
