import { inflateRawSync } from 'node:zlib';

/**
 * Minimal ZIP reader (stored and deflated entries, no ZIP64, no encryption)
 * built on `node:zlib`. Entry names are validated so that nothing can be
 * written outside the extraction directory.
 */

export interface ZipEntry {
  /** Forward-slash relative path, already checked for traversal. */
  name: string;
  data: Buffer;
}

export interface ZipLimits {
  maxEntries?: number;
  maxTotalBytes?: number;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

export function isZip(buffer: Buffer): boolean {
  return buffer.length >= 22 && (buffer.readUInt32LE(0) === LOCAL_SIGNATURE || buffer.readUInt32LE(0) === EOCD_SIGNATURE);
}

/** Normalises an entry name; returns `null` for names that must be rejected. */
export function safeEntryName(raw: string): string | null {
  const name = raw.replace(/\\/g, '/');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\0')) return null;
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..')) return null;
  return parts.join('/');
}

export function readZip(buffer: Buffer, limits: ZipLimits = {}): ZipEntry[] {
  const maxEntries = limits.maxEntries ?? 2000;
  const maxTotal = limits.maxTotalBytes ?? 200 * 1024 * 1024;

  let eocd = -1;
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a ZIP archive.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (count > maxEntries) throw new ZipError(`The archive has too many entries (${count}).`);

  const entries: ZipEntry[] = [];
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new ZipError('The archive directory is corrupt.');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;

    if (rawName.endsWith('/')) continue;
    if (flags & 0x1) throw new ZipError('Encrypted archives are not supported.');
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('ZIP64 archives are not supported.');
    }
    const name = safeEntryName(rawName);
    if (!name) throw new ZipError(`Unsafe entry name in the archive: ${rawName.slice(0, 120)}`);
    total += size;
    if (total > maxTotal) throw new ZipError('The archive is too large when extracted.');

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new ZipError('The archive is corrupt.');
    }
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) throw new ZipError('The archive is truncated.');
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
      } catch {
        throw new ZipError(`Entry ${name} could not be decompressed.`);
      }
    } else throw new ZipError(`Unsupported compression method ${method} for ${name}.`);
    if (data.length !== size) throw new ZipError(`Entry ${name} has an unexpected size.`);
    entries.push({ name, data });
  }
  return entries;
}

export interface MultipartFile {
  field: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

/** Extracts the file parts of a `multipart/form-data` body. */
export function parseMultipartFiles(body: Buffer, contentType: string): MultipartFile[] {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) return [];
  const delimiter = Buffer.from(`--${boundary}`);
  const files: MultipartFile[] = [];
  let position = body.indexOf(delimiter);
  while (position >= 0) {
    const start = position + delimiter.length;
    if (body.subarray(start, start + 2).toString('latin1') === '--') break;
    const next = body.indexOf(delimiter, start);
    if (next < 0) break;
    // Skip the CRLF after the delimiter; drop the CRLF before the next one.
    const part = body.subarray(start + 2, next - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const disposition = /content-disposition:[^\r\n]*/i.exec(headers)?.[0] ?? '';
      const field = /\bname="([^"]*)"/i.exec(disposition)?.[1] ?? '';
      const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1];
      if (filename !== undefined) {
        files.push({
          field,
          filename,
          contentType: /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() ?? 'application/octet-stream',
          data: Buffer.from(part.subarray(headerEnd + 4)),
        });
      }
    }
    position = next;
  }
  return files;
}
