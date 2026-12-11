import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildCrx, buildZip, bytesField, ecKey, rsaKey, varint, type TestKey } from './crx-fixtures';
import {
  CrxError,
  MAX_CRX_HEADER_BYTES,
  WEB_STORE_PUBLISHER_KEY_HASH,
  bytesToExtensionAlphabet,
  extensionIdFromPublicKey,
  parseCrx3,
  verifyCrx3,
  type CrxErrorCode,
} from './crx3';

const developer = rsaKey();
const otherRsa = rsaKey();
const publisher = ecKey();
const archive = buildZip([{ name: 'manifest.json', data: Buffer.from('{"manifest_version":3,"name":"Sample","version":"1.0"}') }]);
const developerId = bytesToExtensionAlphabet(developer.hash.subarray(0, 16));
const publisherPin = publisher.hash.toString('hex');

function idOf(key: TestKey): string {
  return bytesToExtensionAlphabet(key.hash.subarray(0, 16));
}

function refusal(run: () => unknown): { code: CrxErrorCode; message: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof CrxError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error('The package was accepted.');
}

describe('extension IDs', () => {
  it('renders each nibble with the alphabet a-p', () => {
    expect(bytesToExtensionAlphabet(Buffer.from('0123456789abcdef', 'hex'))).toBe('abcdefghijklmnop');
    expect(bytesToExtensionAlphabet(Buffer.from('00ff', 'hex'))).toBe('aapp');
  });

  it('derives the published ID of a known extension from its key', () => {
    // The developer key of React Developer Tools as the Chrome Web Store serves it.
    const key =
      'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA39Lr82J1eer+RvXeQG6HYHb2A6xU/83bcIyOcu+Wu2vYO/jbBvlD3m/xqrU4xSXJ/uAC1XY/YtlRs2X2RE1XiYMMlnqw27QdI5tVcSnKedmTFNAsnSaQ/OZT5tzH3HntLDfrFof5BC5RmFuie+kQKGTh673JW0ZdKTUsW406Fckagl9WpPL+qp3Gah3Jw02zxfQX9yUd5gJHYvv8T31DO9+HsI8lPeEjanURY59rRUfg3JKy1aPfts6eISy9kpHC+LrRSHU2Zp5AuUkOh8qEg6DoHFwBNYX20bdd6ekj0OZiIz/9xj9ceNhAr85QYB0641Tzhs3Tg96k56VNwjdN2QIDAQAB';
    expect(extensionIdFromPublicKey(Buffer.from(key, 'base64'))).toBe('fmkadmapgofadopljbjfkapdkoienihi');
  });

  it('pins the store publisher key by a full SHA-256 hash', () => {
    expect(WEB_STORE_PUBLISHER_KEY_HASH).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('verifyCrx3', () => {
  it('accepts a package signed with one RSA key', () => {
    const crx = buildCrx({ keys: [developer], archive });
    const verified = verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null });
    expect(verified.id).toBe(developerId);
    expect(verified.proofs).toBe(1);
    expect(verified.publicKey.equals(developer.publicKey)).toBe(true);
    expect(verified.archive.equals(archive)).toBe(true);
    // The archive is a view into the bytes that were verified, not a copy made from somewhere else.
    expect(verified.archive.buffer).toBe(crx.buffer);
  });

  it('accepts a package signed with an RSA developer key and an ECDSA publisher key', () => {
    const crx = buildCrx({ keys: [developer, publisher], archive });
    const verified = verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: publisherPin });
    expect(verified.id).toBe(developerId);
    expect(verified.proofs).toBe(2);
    expect(verified.publicKey.equals(developer.publicKey)).toBe(true);
  });

  it('accepts an ECDSA developer key', () => {
    const crx = buildCrx({ keys: [publisher], archive });
    expect(verifyCrx3(crx, { expectedId: idOf(publisher), publisherKeyHash: null }).id).toBe(idOf(publisher));
  });

  it('ignores header fields it does not know', () => {
    const extra = Buffer.concat([varint(7 * 8), varint(300), bytesField(9, Buffer.from('later'))]);
    const crx = buildCrx({ keys: [developer], archive, extraHeader: extra });
    expect(verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null }).id).toBe(developerId);
  });

  it('refuses a package whose archive was changed', () => {
    const crx = buildCrx({ keys: [developer, publisher], archive });
    crx[crx.length - 40] = (crx[crx.length - 40] as number) ^ 0x01;
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: publisherPin })).code).toBe('signature');
  });

  it('refuses a package with bytes appended to the archive', () => {
    const crx = Buffer.concat([buildCrx({ keys: [developer], archive }), Buffer.from('extra')]);
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null })).code).toBe('signature');
  });

  it('refuses a package whose signed header data was changed', () => {
    const crx = buildCrx({ keys: [developer], archive });
    const at = crx.indexOf(developer.hash.subarray(0, 16), 12);
    expect(at).toBeGreaterThan(0);
    crx[at + 3] = (crx[at + 3] as number) ^ 0x10;
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null })).code).toBe('signature');
  });

  it('refuses a package with one valid and one invalid proof', () => {
    for (const corrupt of [0, 1]) {
      const crx = buildCrx({ keys: [developer, publisher], archive, corrupt: [corrupt] });
      expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null })).code).toBe('signature');
    }
    const crx = buildCrx({ keys: [developer, otherRsa], archive, corrupt: [1] });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null })).code).toBe('signature');
  });

  it('refuses a package that names a key none of its proofs was made with', () => {
    const crxId = randomBytes(16);
    const crx = buildCrx({ keys: [developer, publisher], archive, crxId });
    const result = refusal(() => verifyCrx3(crx, { expectedId: bytesToExtensionAlphabet(crxId), publisherKeyHash: null }));
    expect(result.code).toBe('signature');
    expect(result.message).toMatch(/key the package names/);
  });

  it('refuses a package that is validly signed but is another extension', () => {
    const crx = buildCrx({ keys: [otherRsa, publisher], archive });
    const result = refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: publisherPin }));
    expect(result.code).toBe('id-mismatch');
  });

  it('refuses an expected ID that is not an extension ID', () => {
    const crx = buildCrx({ keys: [developer], archive });
    expect(refusal(() => verifyCrx3(crx, { expectedId: '../evil', publisherKeyHash: null })).code).toBe('id-mismatch');
  });

  it('refuses a package without the publisher proof when one is required', () => {
    const crx = buildCrx({ keys: [developer, otherRsa], archive });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: publisherPin })).code).toBe('publisher');
    // The default is the real store key, which no key made here can stand in for.
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId })).code).toBe('publisher');
    const signed = buildCrx({ keys: [developer, publisher], archive });
    expect(refusal(() => verifyCrx3(signed, { expectedId: developerId })).code).toBe('publisher');
  });

  it('does not count a publisher proof that fails to verify', () => {
    const crx = buildCrx({ keys: [developer, publisher], archive, corrupt: [1] });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: publisherPin })).code).toBe('signature');
  });

  it('refuses when the publisher pin is not a hash', () => {
    const crx = buildCrx({ keys: [developer], archive });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: '' })).code).toBe('publisher');
  });

  it('refuses a proof listed under the wrong algorithm', () => {
    const asEcdsa: TestKey = { ...developer, kind: 'ecdsa' };
    const crx = buildCrx({ keys: [asEcdsa], archive });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null })).code).toBe('signature');
  });

  it('refuses ECDSA keys on other curves and weak RSA keys', () => {
    const p384 = ecKey('secp384r1');
    expect(refusal(() => verifyCrx3(buildCrx({ keys: [p384], archive }), { expectedId: idOf(p384), publisherKeyHash: null })).code).toBe('signature');
    const weak = rsaKey(512);
    expect(refusal(() => verifyCrx3(buildCrx({ keys: [weak], archive }), { expectedId: idOf(weak), publisherKeyHash: null })).code).toBe('signature');
  });

  it('refuses a package without proofs', () => {
    const crx = buildCrx({ keys: [], archive, crxId: developer.hash.subarray(0, 16) });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null })).code).toBe('signature');
  });

  it('refuses a CRX2 package', () => {
    const crx = buildCrx({ keys: [developer], archive, version: 2 });
    const result = refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null }));
    expect(result.code).toBe('format');
    expect(result.message).toMatch(/version 2/);
  });

  it('refuses a truncated header', () => {
    const crx = buildCrx({ keys: [developer], archive });
    for (const length of [0, 3, 11, 12, 40, 200]) {
      expect(refusal(() => verifyCrx3(crx.subarray(0, length), { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
    }
    // A header that claims to be shorter than it is cuts a field in half.
    const short = Buffer.from(crx);
    short.writeUInt32LE(crx.readUInt32LE(8) - 5, 8);
    expect(['format', 'signature']).toContain(refusal(() => verifyCrx3(short, { expectedId: developerId, publisherKeyHash: null })).code);
  });

  it('refuses an absurd header size', () => {
    const crx = buildCrx({ keys: [developer], archive });
    for (const size of [0, MAX_CRX_HEADER_BYTES + 1, 0x7fffffff, 0xffffffff]) {
      const copy = Buffer.from(crx);
      copy.writeUInt32LE(size, 8);
      expect(refusal(() => verifyCrx3(copy, { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
    }
    const whole = Buffer.from(crx);
    whole.writeUInt32LE(crx.length - 12, 8);
    expect(refusal(() => verifyCrx3(whole, { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
  });

  it('refuses a plain ZIP passed as a package', () => {
    const result = refusal(() => verifyCrx3(archive, { expectedId: developerId, publisherKeyHash: null }));
    expect(result.code).toBe('format');
  });

  it('refuses a package over the size cap', () => {
    const crx = buildCrx({ keys: [developer], archive });
    expect(refusal(() => verifyCrx3(crx, { expectedId: developerId, publisherKeyHash: null, maxBytes: crx.length - 1 })).code).toBe('format');
  });

  it('refuses repeated signed header data and wrong ID lengths', () => {
    const again = bytesField(10000, bytesField(1, otherRsa.hash.subarray(0, 16)));
    const repeated = buildCrx({ keys: [developer], archive, extraHeader: again });
    expect(refusal(() => verifyCrx3(repeated, { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
    const longId = buildCrx({ keys: [developer], archive, crxId: developer.hash.subarray(0, 20) });
    expect(refusal(() => verifyCrx3(longId, { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
  });

  it('refuses malformed protobuf in the header', () => {
    const group = buildCrx({ keys: [developer], archive, extraHeader: varint(5 * 8 + 3) });
    expect(refusal(() => verifyCrx3(group, { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
    const overrun = buildCrx({ keys: [developer], archive, extraHeader: Buffer.concat([varint(5 * 8 + 2), varint(1000)]) });
    expect(refusal(() => verifyCrx3(overrun, { expectedId: developerId, publisherKeyHash: null })).code).toBe('format');
  });
});

describe('parseCrx3', () => {
  it('exposes the proofs and the named ID without verifying', () => {
    const crx = buildCrx({ keys: [developer, publisher], archive });
    const parsed = parseCrx3(crx);
    expect(parsed.proofs.map((proof) => proof.kind)).toEqual(['rsa', 'ecdsa']);
    expect(parsed.crxId.equals(createHash('sha256').update(developer.publicKey).digest().subarray(0, 16))).toBe(true);
    expect(parsed.archive.equals(archive)).toBe(true);
  });
});
