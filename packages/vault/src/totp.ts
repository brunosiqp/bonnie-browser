import { createHmac, timingSafeEqual } from 'node:crypto';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface TotpOptions {
  /** Unix time in milliseconds. Defaults to the current time. */
  time?: number;
  /** Step length in seconds. Defaults to 30. */
  period?: number;
  /** Number of digits in the code. Defaults to 6. */
  digits?: number;
  /** HMAC algorithm. Defaults to SHA1. */
  algorithm?: TotpAlgorithm;
}

export interface VerifyTotpOptions extends TotpOptions {
  /** Number of steps accepted before and after the current one. Defaults to 1. */
  window?: number;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Invalid base32 character in secret');
    value = ((value << 5) | index) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function normalizeAlgorithm(algorithm: string | undefined): TotpAlgorithm {
  const upper = (algorithm ?? 'SHA1').toUpperCase().replace('-', '');
  if (upper !== 'SHA1' && upper !== 'SHA256' && upper !== 'SHA512') {
    throw new Error(`Unsupported TOTP algorithm: ${algorithm}`);
  }
  return upper;
}

/** RFC 4226 HOTP over a raw key. */
export function generateHotp(
  key: Uint8Array,
  counter: number | bigint,
  digits = 6,
  algorithm: TotpAlgorithm = 'SHA1',
): string {
  if (!Number.isInteger(digits) || digits < 1 || digits > 10) throw new Error('Invalid digit count');
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(normalizeAlgorithm(algorithm).toLowerCase(), key).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return (binary % 10 ** digits).toString().padStart(digits, '0');
}

function counterAt(options: TotpOptions): number {
  const period = options.period ?? 30;
  if (!(period > 0)) throw new Error('Invalid TOTP period');
  return Math.floor((options.time ?? Date.now()) / 1000 / period);
}

/** RFC 6238 TOTP for a base32-encoded shared secret. */
export function generateTotp(secretBase32: string, options: TotpOptions = {}): string {
  return generateHotp(
    base32Decode(secretBase32),
    counterAt(options),
    options.digits ?? 6,
    normalizeAlgorithm(options.algorithm),
  );
}

/** Checks a code against the current step and its neighbours in constant time. */
export function verifyTotp(secretBase32: string, code: string, options: VerifyTotpOptions = {}): boolean {
  const digits = options.digits ?? 6;
  const candidate = code.replace(/\s/g, '');
  if (!/^\d+$/.test(candidate) || candidate.length !== digits) return false;
  const key = base32Decode(secretBase32);
  const algorithm = normalizeAlgorithm(options.algorithm);
  const window = Math.max(0, Math.floor(options.window ?? 1));
  const current = counterAt(options);
  const given = Buffer.from(candidate);
  let ok = false;
  for (let delta = -window; delta <= window; delta++) {
    const counter = current + delta;
    if (counter < 0) continue;
    const expected = Buffer.from(generateHotp(key, counter, digits, algorithm));
    if (timingSafeEqual(expected, given)) ok = true;
  }
  return ok;
}

export interface OtpauthParams {
  type: 'totp' | 'hotp';
  /** Full label as written in the URI, e.g. "Issuer:account". */
  label: string;
  issuer?: string;
  account: string;
  /** Base32 secret, upper-cased and without padding. */
  secret: string;
  algorithm: TotpAlgorithm;
  digits: number;
  /** Step length in seconds (TOTP). */
  period: number;
  /** Initial counter (HOTP only). */
  counter?: number;
}

/** Parses an `otpauth://` provisioning URI. Throws on malformed input. */
export function parseOtpauthUri(uri: string): OtpauthParams {
  let url: URL;
  try {
    url = new URL(uri.trim());
  } catch {
    throw new Error('Invalid otpauth URI');
  }
  if (url.protocol !== 'otpauth:') throw new Error('Invalid otpauth URI: wrong scheme');
  const type = url.hostname.toLowerCase();
  if (type !== 'totp' && type !== 'hotp') throw new Error(`Unsupported otpauth type: ${type}`);

  const label = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const colon = label.indexOf(':');
  const labelIssuer = colon >= 0 ? label.slice(0, colon).trim() : undefined;
  const account = (colon >= 0 ? label.slice(colon + 1) : label).trim();

  const rawSecret = url.searchParams.get('secret');
  if (!rawSecret) throw new Error('Invalid otpauth URI: missing secret');
  const secret = rawSecret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (base32Decode(secret).length === 0) throw new Error('Invalid otpauth URI: empty secret');

  const digits = Number(url.searchParams.get('digits') ?? 6);
  const period = Number(url.searchParams.get('period') ?? 30);
  if (!Number.isInteger(digits) || digits < 1 || digits > 10) throw new Error('Invalid otpauth URI: digits');
  if (!Number.isInteger(period) || period < 1) throw new Error('Invalid otpauth URI: period');

  const params: OtpauthParams = {
    type,
    label,
    account,
    secret,
    algorithm: normalizeAlgorithm(url.searchParams.get('algorithm') ?? undefined),
    digits,
    period,
  };
  const issuer = url.searchParams.get('issuer') ?? labelIssuer;
  if (issuer) params.issuer = issuer;
  if (type === 'hotp') {
    const counter = Number(url.searchParams.get('counter'));
    if (!url.searchParams.has('counter') || !Number.isInteger(counter) || counter < 0) {
      throw new Error('Invalid otpauth URI: counter');
    }
    params.counter = counter;
  }
  return params;
}
