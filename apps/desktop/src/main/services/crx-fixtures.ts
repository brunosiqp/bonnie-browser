import { createHash, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';

/** Builders for the package tests: a tiny ZIP writer and a CRX3 writer. Not used by the application. */

export interface ZipFile {
  name: string;
  data?: Buffer;
  /** Unix mode for the high word of the external attributes. */
  mode?: number;
  deflate?: boolean;
  /** Overrides the uncompressed size written to the directory. */
  declaredSize?: number;
}

export function buildZip(files: ZipFile[]): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const data = file.data ?? Buffer.alloc(0);
    const name = Buffer.from(file.name, 'utf8');
    const body = file.deflate ? deflateRawSync(data) : data;
    const method = file.deflate ? 8 : 0;
    const size = file.declaredSize ?? data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(file.mode === undefined ? 20 : (3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((file.mode ?? 0) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    parts.push(local, name, body);
    directory.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directorySize = directory.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

// ------------------------------------------------------------ protobuf

export function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

export function bytesField(number: number, payload: Buffer): Buffer {
  return Buffer.concat([varint(number * 8 + 2), varint(payload.length), payload]);
}

// ------------------------------------------------------------ keys and packages

export interface TestKey {
  kind: 'rsa' | 'ecdsa';
  privateKey: KeyObject;
  /** DER SubjectPublicKeyInfo. */
  publicKey: Buffer;
  /** SHA-256 of the public key. */
  hash: Buffer;
}

function wrap(kind: 'rsa' | 'ecdsa', pair: { publicKey: KeyObject; privateKey: KeyObject }): TestKey {
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' });
  return { kind, privateKey: pair.privateKey, publicKey, hash: createHash('sha256').update(publicKey).digest() };
}

export function rsaKey(modulusLength = 2048): TestKey {
  return wrap('rsa', generateKeyPairSync('rsa', { modulusLength }));
}

export function ecKey(namedCurve = 'prime256v1'): TestKey {
  return wrap('ecdsa', generateKeyPairSync('ec', { namedCurve }));
}

export function signedPayload(signedHeaderData: Buffer, archive: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([Buffer.from('CRX3 SignedData\u0000', 'latin1'), length, signedHeaderData, archive]);
}

export interface BuildCrxOptions {
  /** Keys that sign the package. The first one is the developer key unless `crxId` says otherwise. */
  keys: TestKey[];
  archive: Buffer;
  /** Defaults to the first 16 bytes of the hash of the first key. */
  crxId?: Buffer;
  /** Indexes into `keys` whose signature is replaced by one over other data. */
  corrupt?: number[];
  version?: number;
  /** Extra bytes appended to the protobuf header. */
  extraHeader?: Buffer;
}

export function buildCrx(options: BuildCrxOptions): Buffer {
  const crxId = options.crxId ?? (options.keys[0] as TestKey).hash.subarray(0, 16);
  const signedHeaderData = bytesField(1, crxId);
  const payload = signedPayload(signedHeaderData, options.archive);
  const proofs = options.keys.map((key, index) => {
    const data = options.corrupt?.includes(index) ? Buffer.concat([payload, Buffer.from('x')]) : payload;
    const signature = createSign('sha256').update(data).sign(key.privateKey);
    const proof = Buffer.concat([bytesField(1, key.publicKey), bytesField(2, signature)]);
    return bytesField(key.kind === 'rsa' ? 2 : 3, proof);
  });
  const header = Buffer.concat([...proofs, bytesField(10000, signedHeaderData), options.extraHeader ?? Buffer.alloc(0)]);
  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'latin1');
  prefix.writeUInt32LE(options.version ?? 3, 4);
  prefix.writeUInt32LE(header.length, 8);
  return Buffer.concat([prefix, header, options.archive]);
}
