import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateHotp,
  generateTotp,
  parseOtpauthUri,
  verifyTotp,
  type TotpAlgorithm,
} from './totp.js';

// Shared secrets from RFC 6238, Appendix B.
const SECRETS: Record<TotpAlgorithm, string> = {
  SHA1: base32Encode(Buffer.from('12345678901234567890')),
  SHA256: base32Encode(Buffer.from('12345678901234567890123456789012')),
  SHA512: base32Encode(Buffer.from('1234567890123456789012345678901234567890123456789012345678901234')),
};

const RFC6238_VECTORS: Array<[number, string, string, string]> = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

describe('base32', () => {
  it('round-trips and matches RFC 4648 vectors', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI======').toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb-oi').toString()).toBe('foobar');
    const long = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff));
    expect(base32Decode(base32Encode(long)).equals(long)).toBe(true);
    expect(() => base32Decode('MZXW1')).toThrow();
  });
});

describe('generateHotp', () => {
  it('matches RFC 4226 Appendix D', () => {
    const key = Buffer.from('12345678901234567890');
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => expect(generateHotp(key, counter)).toBe(code));
  });
});

describe('generateTotp', () => {
  it.each(RFC6238_VECTORS)('matches RFC 6238 at T=%i', (seconds, sha1, sha256, sha512) => {
    const time = seconds * 1000;
    expect(generateTotp(SECRETS.SHA1, { time, digits: 8, algorithm: 'SHA1' })).toBe(sha1);
    expect(generateTotp(SECRETS.SHA256, { time, digits: 8, algorithm: 'SHA256' })).toBe(sha256);
    expect(generateTotp(SECRETS.SHA512, { time, digits: 8, algorithm: 'SHA512' })).toBe(sha512);
  });

  it('defaults to six digits, SHA1 and a 30 second period', () => {
    expect(generateTotp(SECRETS.SHA1, { time: 59_000 })).toBe('287082');
    expect(generateTotp(SECRETS.SHA1, { time: 59_000, period: 60 })).toBe(generateHotp(Buffer.from('12345678901234567890'), 0));
    expect(generateTotp(SECRETS.SHA1)).toMatch(/^\d{6}$/);
  });
});

describe('verifyTotp', () => {
  const time = 1111111111 * 1000;

  it('accepts the current code and adjacent steps within the window', () => {
    expect(verifyTotp(SECRETS.SHA1, '14050471', { time, digits: 8 })).toBe(true);
    const previous = generateTotp(SECRETS.SHA1, { time: time - 30_000, digits: 8 });
    expect(verifyTotp(SECRETS.SHA1, previous, { time, digits: 8 })).toBe(true);
    expect(verifyTotp(SECRETS.SHA1, previous, { time, digits: 8, window: 0 })).toBe(false);
  });

  it('rejects stale, wrong and malformed codes', () => {
    const old = generateTotp(SECRETS.SHA1, { time: time - 120_000, digits: 8 });
    expect(verifyTotp(SECRETS.SHA1, old, { time, digits: 8 })).toBe(false);
    expect(verifyTotp(SECRETS.SHA1, '00000000', { time, digits: 8 })).toBe(false);
    expect(verifyTotp(SECRETS.SHA1, '1405047', { time, digits: 8 })).toBe(false);
    expect(verifyTotp(SECRETS.SHA1, 'abcdefgh', { time, digits: 8 })).toBe(false);
  });
});

describe('parseOtpauthUri', () => {
  it('parses a full TOTP URI', () => {
    const parsed = parseOtpauthUri(
      'otpauth://totp/Example%20Co:alice@example.test?secret=jbsw%20y3dp&issuer=Example%20Co&algorithm=SHA256&digits=8&period=60',
    );
    expect(parsed).toEqual({
      type: 'totp',
      label: 'Example Co:alice@example.test',
      issuer: 'Example Co',
      account: 'alice@example.test',
      secret: 'JBSWY3DP',
      algorithm: 'SHA256',
      digits: 8,
      period: 60,
    });
  });

  it('applies defaults and reads the issuer from the label', () => {
    const parsed = parseOtpauthUri('otpauth://totp/Service:bob?secret=JBSWY3DPEHPK3PXP');
    expect(parsed).toMatchObject({ issuer: 'Service', account: 'bob', algorithm: 'SHA1', digits: 6, period: 30 });
    expect(generateTotp(parsed.secret, { time: 0 })).toMatch(/^\d{6}$/);
  });

  it('parses HOTP counters', () => {
    expect(parseOtpauthUri('otpauth://hotp/bob?secret=JBSWY3DP&counter=7').counter).toBe(7);
  });

  it('rejects malformed URIs', () => {
    expect(() => parseOtpauthUri('https://example.test/')).toThrow();
    expect(() => parseOtpauthUri('otpauth://totp/bob')).toThrow();
    expect(() => parseOtpauthUri('otpauth://totp/bob?secret=!!!')).toThrow();
    expect(() => parseOtpauthUri('otpauth://hotp/bob?secret=JBSWY3DP')).toThrow();
    expect(() => parseOtpauthUri('otpauth://totp/bob?secret=JBSWY3DP&algorithm=MD5')).toThrow();
    expect(() => parseOtpauthUri('not a uri')).toThrow();
  });
});
