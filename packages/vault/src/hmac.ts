import { createHmac, timingSafeEqual } from 'node:crypto';

export const DEFAULT_HMAC_TOLERANCE_SECONDS = 300;

export interface SignHmacOptions {
  /** Unix time in seconds. Defaults to the current time. */
  timestamp?: number;
}

export interface VerifyHmacOptions {
  /** Maximum accepted clock distance in seconds. Defaults to 300. */
  toleranceSeconds?: number;
  /** Current Unix time in seconds. Defaults to the system clock. */
  now?: number;
}

type Body = string | Uint8Array;

function digest(secret: string | Uint8Array, timestamp: number, body: Body): Buffer {
  const mac = createHmac('sha256', secret);
  mac.update(`${timestamp}.`);
  mac.update(body);
  return mac.digest();
}

/** Builds a `t=<unix>,v1=<hex>` signature header over `${t}.${body}`. */
export function signHmac(secret: string | Uint8Array, body: Body, options: SignHmacOptions = {}): string {
  const timestamp = Math.floor(options.timestamp ?? Date.now() / 1000);
  return `t=${timestamp},v1=${digest(secret, timestamp, body).toString('hex')}`;
}

/**
 * Verifies a signature header produced by signHmac. Returns false for a
 * malformed header, a signature mismatch or a timestamp outside tolerance.
 */
export function verifyHmac(
  secret: string | Uint8Array,
  body: Body,
  header: string,
  options: VerifyHmacOptions = {},
): boolean {
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === 't' && /^\d{1,15}$/.test(value)) timestamp = Number(value);
    else if (name === 'v1') signatures.push(value.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) return false;

  const expected = digest(secret, timestamp, body);
  let matched = false;
  for (const signature of signatures) {
    if (!/^[0-9a-f]{64}$/.test(signature)) continue;
    if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) matched = true;
  }
  if (!matched) return false;

  const tolerance = options.toleranceSeconds ?? DEFAULT_HMAC_TOLERANCE_SECONDS;
  const now = options.now ?? Date.now() / 1000;
  return Math.abs(now - timestamp) <= tolerance;
}
