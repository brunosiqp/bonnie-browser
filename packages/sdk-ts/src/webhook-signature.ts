import { createHmac, timingSafeEqual } from 'node:crypto';

/** Header that carries the signature of a webhook delivery. */
export const WEBHOOK_SIGNATURE_HEADER = 'bonnie-signature';
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

type Body = string | Uint8Array;

interface ParsedHeader {
  timestamp: number;
  signatures: string[];
}

function parseHeader(header: string | null | undefined): ParsedHeader | null {
  if (typeof header !== 'string') return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === 't' && /^\d{1,15}$/.test(value)) timestamp = Number(value);
    else if (name === 'v1' && /^[0-9a-fA-F]{64}$/.test(value)) signatures.push(value.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

function withinTolerance(timestamp: number, toleranceSeconds: number, now: number): boolean {
  return Math.abs(now - timestamp) <= toleranceSeconds;
}

/**
 * Builds the `t=<unix>,v1=<hex>` header for a body: HMAC-SHA256 of
 * `<t>.<body>` keyed with the webhook secret. Useful for tests of a receiver.
 */
export function signWebhookPayload(secret: string, body: Body, timestamp: number = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret);
  mac.update(`${timestamp}.`);
  mac.update(body);
  return `t=${timestamp},v1=${mac.digest('hex')}`;
}

/**
 * Checks the signature header of a webhook delivery against the raw request
 * body (the bytes as received, before any JSON parsing).
 *
 * Returns `false` for a malformed header, a mismatch, or a timestamp further
 * than `toleranceSeconds` (default 300) from the current time. The comparison
 * is constant-time. Several `v1` values are accepted so that deliveries stay
 * valid while a secret is being rotated.
 */
export function verifyWebhookSignature(
  secret: string,
  body: Body,
  header: string | null | undefined,
  toleranceSeconds: number = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  now: number = Date.now() / 1000,
): boolean {
  const parsed = parseHeader(header);
  if (!parsed || !secret) return false;
  const mac = createHmac('sha256', secret);
  mac.update(`${parsed.timestamp}.`);
  mac.update(body);
  const expected = mac.digest();
  let matched = false;
  for (const signature of parsed.signatures) {
    if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) matched = true;
  }
  return matched && withinTolerance(parsed.timestamp, toleranceSeconds, now);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

/**
 * Same check as `verifyWebhookSignature`, built on WebCrypto for runtimes
 * without `node:crypto` (edge workers, browsers, Deno).
 */
export async function verifyWebhookSignatureAsync(
  secret: string,
  body: Body,
  header: string | null | undefined,
  toleranceSeconds: number = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  now: number = Date.now() / 1000,
): Promise<boolean> {
  const parsed = parseHeader(header);
  if (!parsed || !secret) return false;
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${parsed.timestamp}.`);
  const payload = typeof body === 'string' ? encoder.encode(body) : body;
  const message = new Uint8Array(prefix.length + payload.length);
  message.set(prefix, 0);
  message.set(payload, prefix.length);
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  let matched = false;
  for (const signature of parsed.signatures) {
    // `subtle.verify` compares in constant time.
    if (await subtle.verify('HMAC', key, hexToBytes(signature), message)) matched = true;
  }
  return matched && withinTolerance(parsed.timestamp, toleranceSeconds, now);
}
