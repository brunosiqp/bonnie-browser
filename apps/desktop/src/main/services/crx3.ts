import { createHash, createPublicKey, createVerify, type KeyObject } from 'node:crypto';

/**
 * Reader and verifier for CRX3 extension packages.
 *
 * Layout: "Cr24", version (uint32 LE, must be 3), header size (uint32 LE), a
 * protobuf `CrxFileHeader` and then the ZIP archive. The header carries one or
 * more key proofs (RSA or ECDSA P-256, both with SHA-256) over the signed
 * header data and the archive. The signed header data names the extension by
 * the first 16 bytes of the SHA-256 of its developer key.
 *
 * Nothing here touches the disk: the caller hands in the downloaded bytes and
 * gets back the very slice of them that was verified.
 */

export type CrxErrorCode = 'format' | 'signature' | 'id-mismatch' | 'publisher' | 'manifest' | 'archive';

export class CrxError extends Error {
  readonly code: CrxErrorCode;

  constructor(code: CrxErrorCode, message: string) {
    super(message);
    this.name = 'CrxError';
    this.code = code;
  }
}

/** Largest protobuf header accepted. Real headers are a few kilobytes. */
export const MAX_CRX_HEADER_BYTES = 256 * 1024;
/** Largest package accepted, header and archive together. */
export const MAX_CRX_BYTES = 200 * 1024 * 1024;
/** More proofs than this is not a package any store produces. */
export const MAX_CRX_PROOFS = 16;

/**
 * SHA-256 of the DER SubjectPublicKeyInfo of the ECDSA P-256 key the Chrome
 * Web Store signs every package it serves with (hex). A package downloaded
 * from the store must carry a valid proof made with this key in addition to
 * the developer proof.
 */
export const WEB_STORE_PUBLISHER_KEY_HASH = '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';

const MAGIC = 'Cr24';
const SIGNATURE_CONTEXT = Buffer.from('CRX3 SignedData\u0000', 'latin1');
const SMALLEST_ARCHIVE = 22;
const ID_BYTES = 16;
const EXTENSION_ID = /^[a-p]{32}$/;

// ------------------------------------------------------------ extension IDs

/** Renders bytes with the alphabet a-p, one letter per nibble. */
export function bytesToExtensionAlphabet(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCharCode(97 + (byte >> 4), 97 + (byte & 0x0f));
  }
  return text;
}

/** The extension ID that belongs to a DER SubjectPublicKeyInfo. */
export function extensionIdFromPublicKey(publicKey: Uint8Array): string {
  return bytesToExtensionAlphabet(createHash('sha256').update(publicKey).digest().subarray(0, ID_BYTES));
}

// ------------------------------------------------------------ protobuf

interface ProtoField {
  number: number;
  /** Payload of a length-delimited field, null for every other wire type. */
  bytes: Buffer | null;
}

function readVarint(buffer: Buffer, start: number): { value: number; next: number } {
  let value = 0;
  let scale = 1;
  for (let index = start; index < buffer.length && index < start + 10; index += 1) {
    const byte = buffer[index] as number;
    value += (byte & 0x7f) * scale;
    scale *= 128;
    if ((byte & 0x80) === 0) return { value, next: index + 1 };
  }
  throw new CrxError('format', 'The package header is malformed.');
}

/** Splits a protobuf message into its top-level fields. Groups are refused. */
function readFields(buffer: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let cursor = 0;
  while (cursor < buffer.length) {
    const tag = readVarint(buffer, cursor);
    if (tag.value > 0xffffffff) throw new CrxError('format', 'The package header is malformed.');
    const number = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    cursor = tag.next;
    if (number === 0) throw new CrxError('format', 'The package header is malformed.');
    if (wire === 0) {
      cursor = readVarint(buffer, cursor).next;
      fields.push({ number, bytes: null });
    } else if (wire === 1 || wire === 5) {
      cursor += wire === 1 ? 8 : 4;
      if (cursor > buffer.length) throw new CrxError('format', 'The package header is malformed.');
      fields.push({ number, bytes: null });
    } else if (wire === 2) {
      const length = readVarint(buffer, cursor);
      const end = length.next + length.value;
      if (length.value > buffer.length || end > buffer.length) throw new CrxError('format', 'The package header is malformed.');
      fields.push({ number, bytes: buffer.subarray(length.next, end) });
      cursor = end;
    } else {
      throw new CrxError('format', 'The package header is malformed.');
    }
  }
  return fields;
}

/** Returns the payload of the only occurrence of a bytes field, or null when it is absent. */
function singleBytes(fields: ProtoField[], number: number): Buffer | null {
  const matches = fields.filter((field) => field.number === number);
  if (matches.length === 0) return null;
  const [only] = matches;
  if (matches.length > 1 || !only || !only.bytes) throw new CrxError('format', 'The package header is malformed.');
  return only.bytes;
}

// ------------------------------------------------------------ parsing

export type CrxProofKind = 'rsa' | 'ecdsa';

export interface CrxProof {
  kind: CrxProofKind;
  /** DER SubjectPublicKeyInfo. */
  publicKey: Buffer;
  signature: Buffer;
}

export interface ParsedCrx3 {
  proofs: CrxProof[];
  /** The serialized `SignedData` message, exactly as it was signed. */
  signedHeaderData: Buffer;
  /** The 16 bytes that name the extension. */
  crxId: Buffer;
  /** The ZIP archive: every byte after the header. */
  archive: Buffer;
}

const FIELD_RSA_PROOFS = 2;
const FIELD_ECDSA_PROOFS = 3;
const FIELD_SIGNED_HEADER_DATA = 10000;

function readProofs(fields: ProtoField[], number: number, kind: CrxProofKind): CrxProof[] {
  const proofs: CrxProof[] = [];
  for (const field of fields) {
    if (field.number !== number) continue;
    if (!field.bytes) throw new CrxError('format', 'The package header is malformed.');
    const inner = readFields(field.bytes);
    const publicKey = singleBytes(inner, 1);
    const signature = singleBytes(inner, 2);
    if (!publicKey || !signature || publicKey.length === 0 || signature.length === 0) {
      throw new CrxError('signature', 'The package has a key proof without a key or without a signature.');
    }
    proofs.push({ kind, publicKey, signature });
  }
  return proofs;
}

/** Checks the framing and the header structure. Verifies no signature. */
export function parseCrx3(crx: Buffer, maxBytes: number = MAX_CRX_BYTES): ParsedCrx3 {
  if (crx.length > maxBytes) throw new CrxError('format', 'The package is too large.');
  if (crx.length < 12 || crx.subarray(0, 4).toString('latin1') !== MAGIC) {
    throw new CrxError('format', 'The file is not an extension package.');
  }
  const version = crx.readUInt32LE(4);
  if (version !== 3) throw new CrxError('format', `Package format version ${version} is not supported.`);
  const headerSize = crx.readUInt32LE(8);
  if (headerSize === 0 || headerSize > MAX_CRX_HEADER_BYTES) throw new CrxError('format', 'The package header has an invalid size.');
  const archiveStart = 12 + headerSize;
  if (archiveStart > crx.length) throw new CrxError('format', 'The package header is truncated.');
  const archive = crx.subarray(archiveStart);
  if (archive.length < SMALLEST_ARCHIVE) throw new CrxError('format', 'The package has no archive.');

  const fields = readFields(crx.subarray(12, archiveStart));
  const proofs = [...readProofs(fields, FIELD_RSA_PROOFS, 'rsa'), ...readProofs(fields, FIELD_ECDSA_PROOFS, 'ecdsa')];
  if (proofs.length === 0) throw new CrxError('signature', 'The package is not signed.');
  if (proofs.length > MAX_CRX_PROOFS) throw new CrxError('format', 'The package has too many key proofs.');

  const signedHeaderData = singleBytes(fields, FIELD_SIGNED_HEADER_DATA);
  if (!signedHeaderData) throw new CrxError('format', 'The package has no signed header data.');
  const crxId = singleBytes(readFields(signedHeaderData), 1);
  if (!crxId || crxId.length !== ID_BYTES) throw new CrxError('format', 'The package does not name its extension.');

  return { proofs, signedHeaderData, crxId, archive };
}

// ------------------------------------------------------------ verification

function loadKey(proof: CrxProof): KeyObject | null {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: proof.publicKey, format: 'der', type: 'spki' });
  } catch {
    return null;
  }
  if (proof.kind === 'rsa') {
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    return key.asymmetricKeyType === 'rsa' && bits >= 1024 ? key : null;
  }
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
}

function proofVerifies(proof: CrxProof, parsed: ParsedCrx3): boolean {
  const key = loadKey(proof);
  if (!key) return false;
  const length = Buffer.alloc(4);
  length.writeUInt32LE(parsed.signedHeaderData.length, 0);
  try {
    // RSA keys verify as RSASSA-PKCS1-v1_5 and EC keys expect a DER signature: both are the defaults.
    const verifier = createVerify('sha256');
    verifier.update(SIGNATURE_CONTEXT);
    verifier.update(length);
    verifier.update(parsed.signedHeaderData);
    verifier.update(parsed.archive);
    return verifier.verify(key, proof.signature);
  } catch {
    return false;
  }
}

export interface CrxVerifyOptions {
  /** The extension the caller asked for. The package must be that extension. */
  expectedId: string;
  /**
   * SHA-256 (hex) of a key that must have signed the package besides the
   * developer key. Defaults to the Chrome Web Store publisher key; `null`
   * turns the requirement off (packages that do not come from the store).
   */
  publisherKeyHash?: string | null;
  /** Defaults to MAX_CRX_BYTES. */
  maxBytes?: number;
}

export interface VerifiedCrx {
  /** The verified extension ID. */
  id: string;
  /** The developer key (DER SubjectPublicKeyInfo) the ID derives from. */
  publicKey: Buffer;
  /** The archive that was signed: a view into the buffer that was passed in. */
  archive: Buffer;
  /** How many proofs the package carries; all of them verified. */
  proofs: number;
}

/**
 * Verifies a CRX3 package held in memory and returns its archive.
 *
 * Every proof in the header must verify, one of them must be made with the key
 * the package names as its own, that name must be the expected extension ID,
 * and, unless turned off, one of them must be made with the publisher key.
 */
export function verifyCrx3(crx: Buffer, options: CrxVerifyOptions): VerifiedCrx {
  const expectedId = options.expectedId;
  if (!EXTENSION_ID.test(expectedId)) throw new CrxError('id-mismatch', 'The expected extension ID is not valid.');
  const publisherKeyHash = options.publisherKeyHash === undefined ? WEB_STORE_PUBLISHER_KEY_HASH : options.publisherKeyHash;
  if (publisherKeyHash !== null && !/^[0-9a-f]{64}$/i.test(publisherKeyHash)) {
    throw new CrxError('publisher', 'The publisher key is not configured, so store packages cannot be verified.');
  }

  const parsed = parseCrx3(crx, options.maxBytes ?? MAX_CRX_BYTES);

  let developerKey: Buffer | null = null;
  let publisherSeen = false;
  for (const proof of parsed.proofs) {
    if (!proofVerifies(proof, parsed)) throw new CrxError('signature', 'A signature in the package does not verify.');
    const hash = createHash('sha256').update(proof.publicKey).digest();
    if (!developerKey && hash.subarray(0, ID_BYTES).equals(parsed.crxId)) developerKey = proof.publicKey;
    if (publisherKeyHash !== null && hash.toString('hex') === publisherKeyHash.toLowerCase()) publisherSeen = true;
  }
  if (!developerKey) throw new CrxError('signature', 'No signature in the package was made with the key the package names.');

  const id = bytesToExtensionAlphabet(parsed.crxId);
  if (id !== expectedId) throw new CrxError('id-mismatch', `The package is extension ${id}, not ${expectedId}.`);
  if (publisherKeyHash !== null && !publisherSeen) throw new CrxError('publisher', 'The package is not signed by the store.');

  return { id, publicKey: developerKey, archive: parsed.archive, proofs: parsed.proofs.length };
}
