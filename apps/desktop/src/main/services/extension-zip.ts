import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';

/**
 * Minimal ZIP reader for extension archives held in memory. It reads the
 * central directory, supports stored and deflated entries and refuses what it
 * does not fully understand (encryption, ZIP64, multi-disk archives, links),
 * archives beyond the limits below and any entry whose name could land outside
 * the extraction directory.
 */

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

export interface ArchiveLimits {
  /** Defaults to 10000. */
  maxEntries?: number;
  /** Sum of the uncompressed sizes. Defaults to 400 MiB. */
  maxTotalBytes?: number;
  /** One uncompressed entry. Defaults to 200 MiB. */
  maxEntryBytes?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** Validates an entry name and returns it with forward slashes, or throws. */
export function safeEntryName(raw: string): string {
  if (!raw || raw.includes('\u0000')) throw new ArchiveError('The archive has an entry with an invalid name.');
  const name = raw.replace(/\\/g, '/');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new ArchiveError('The archive has an entry with an absolute path.');
  const directory = name.endsWith('/');
  const segments = (directory ? name.slice(0, -1) : name).split('/');
  for (const segment of segments) {
    const unsafe = segment === '' || segment === '.' || segment === '..' || /[<>:"|?*\u0000-\u001f]/.test(segment) || /[. ]$/.test(segment);
    // Device names would be opened as devices on Windows.
    if (unsafe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) {
      throw new ArchiveError('The archive has an entry with an unsafe path.');
    }
  }
  return segments.join('/') + (directory ? '/' : '');
}

interface Entry {
  name: string;
  directory: boolean;
  method: number;
  checksum: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

function readDirectory(zip: Buffer, limits: ArchiveLimits): Entry[] {
  const maxEntries = limits.maxEntries ?? 10000;
  const maxTotalBytes = limits.maxTotalBytes ?? 400 * 1024 * 1024;
  const maxEntryBytes = limits.maxEntryBytes ?? 200 * 1024 * 1024;

  // The end of central directory record sits at the end, before an optional comment.
  let eocd = -1;
  for (let offset = zip.length - 22; offset >= Math.max(0, zip.length - 22 - 0xffff); offset -= 1) {
    if (zip.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError('The file is not a ZIP archive.');
  const count = zip.readUInt16LE(eocd + 10);
  const directorySize = zip.readUInt32LE(eocd + 12);
  const directoryOffset = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt16LE(eocd + 4) !== 0 || count !== zip.readUInt16LE(eocd + 8)) throw new ArchiveError('Multi-disk archives are not supported.');
  if (count === 0xffff || directoryOffset === 0xffffffff || directorySize === 0xffffffff) throw new ArchiveError('ZIP64 archives are not supported.');
  if (count > maxEntries) throw new ArchiveError(`The archive has more than ${maxEntries} entries.`);
  if (directoryOffset + directorySize > eocd) throw new ArchiveError('The archive is corrupt.');

  const entries: Entry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > eocd || zip.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) throw new ArchiveError('The archive is corrupt.');
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const checksum = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const mode = zip.readUInt32LE(cursor + 38) >>> 16;
    const localOffset = zip.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extraLength + commentLength > eocd) throw new ArchiveError('The archive is corrupt.');
    const rawName = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) throw new ArchiveError('Encrypted archives are not supported.');
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new ArchiveError('ZIP64 archives are not supported.');
    if (method !== 0 && method !== 8) throw new ArchiveError(`Unsupported compression method ${method}.`);
    // Unix archives keep the file mode in the high word: only regular files and directories pass.
    const type = mode & 0xf000;
    if (type !== 0 && type !== 0x8000 && type !== 0x4000) throw new ArchiveError('Archives with links or special files are not supported.');
    const name = safeEntryName(rawName);
    const directory = name.endsWith('/');
    if (type === 0x4000 && !directory) throw new ArchiveError('The archive is corrupt.');
    // Windows and macOS fold case: two names that differ only by case would overwrite each other.
    const key = name.replace(/\/$/, '').toLowerCase();
    if (seen.has(key)) throw new ArchiveError('The archive lists an entry more than once.');
    seen.add(key);
    if (size > maxEntryBytes) throw new ArchiveError('The archive has an entry that is too large.');
    total += size;
    if (total > maxTotalBytes) throw new ArchiveError('The archive is too large once extracted.');
    entries.push({ name, directory, method, checksum, compressedSize, size, localOffset });
  }
  return entries;
}

function readEntry(zip: Buffer, entry: Entry): Buffer {
  const { localOffset, compressedSize, size } = entry;
  if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) throw new ArchiveError('The archive is corrupt.');
  const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
  if (start + compressedSize > zip.length) throw new ArchiveError('The archive is corrupt.');
  const raw = zip.subarray(start, start + compressedSize);
  let data: Buffer;
  try {
    // The declared size caps the output, which defuses decompression bombs.
    data = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
  } catch {
    throw new ArchiveError('The archive has an entry that could not be decompressed.');
  }
  if (data.length !== size || crc32(data) !== entry.checksum) throw new ArchiveError('The archive has a corrupt entry.');
  return data;
}

/**
 * Extracts an archive into `targetDir`, which must be new or empty. The whole
 * directory is validated before the first byte is written. Returns the number
 * of files written.
 */
export function extractArchive(zip: Buffer, targetDir: string, limits: ArchiveLimits = {}): number {
  const entries = readDirectory(zip, limits);
  const base = resolve(targetDir);
  mkdirSync(base, { recursive: true });
  let written = 0;
  for (const entry of entries) {
    const full = resolve(base, ...entry.name.split('/').filter(Boolean));
    // Belt and braces: names were validated, but never write outside the target.
    if (!full.startsWith(base + sep)) throw new ArchiveError('The archive has an entry with an unsafe path.');
    if (entry.directory) {
      mkdirSync(full, { recursive: true });
      continue;
    }
    const data = readEntry(zip, entry);
    mkdirSync(dirname(full), { recursive: true });
    // `wx` never follows or replaces something that is already there.
    writeFileSync(full, data, { flag: 'wx' });
    written += 1;
  }
  return written;
}
