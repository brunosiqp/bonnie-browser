import { createHmac } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decodes an RFC 4648 base32 string (padding and whitespace tolerated). */
export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]/g, "");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(bytes);
}

export interface TotpOptions {
  /** Time step in seconds (default 30). */
  step?: number;
  /** Number of digits (default 6). */
  digits?: number;
}

/**
 * RFC 6238 TOTP with HMAC-SHA-1.
 * @param secret base32-encoded shared secret
 * @param timeMs Unix time in milliseconds (defaults to now)
 */
export function totp(secret: string, timeMs: number = Date.now(), options: TotpOptions = {}): string {
  const step = options.step ?? 30;
  const digits = options.digits ?? 6;
  const counter = Math.floor(timeMs / 1000 / step);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

/** Checks a code against the current step and `window` steps on each side. */
export function verifyTotp(secret: string, code: string, timeMs: number = Date.now(), window = 1): boolean {
  const candidate = code.trim();
  if (!/^\d{6}$/.test(candidate)) return false;
  for (let drift = -window; drift <= window; drift++) {
    if (totp(secret, timeMs + drift * 30_000) === candidate) return true;
  }
  return false;
}
