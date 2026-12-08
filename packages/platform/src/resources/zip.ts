import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * Minimal ZIP reader for uploaded archives. It reads the central directory,
 * supports stored and deflated entries and refuses everything it does not
 * fully understand (encryption, ZIP64, multi-disk archives, links) as well as
 * any entry whose name could land outside the extraction directory.
 */

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipLimits {
  /** Defaults to 5000. */
  maxEntries?: number;
  /** Sum of the uncompressed sizes. Defaults to 200 MiB. */
  maxTotalBytes?: number;
  /** One uncompressed entry. Defaults to 100 MiB. */
  maxEntryBytes?: number;
}

export interface ZipEntry {
  /** Forward-slash separated, validated relative path. */
  name: string;
  directory: boolean;
  compressedSize: number;
  size: number;
  /** Decompresses the entry and verifies its checksum. */
  read(): Buffer;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** Validates an entry name and returns it with forward slashes, or throws. */
export function safeEntryName(raw: string): string {
  if (!raw || raw.includes('\u0000')) throw new ZipError('The archive has an entry with an invalid name.');
  const name = raw.replace(/\\/g, '/');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ZipError(`The archive entry "${raw.slice(0, 80)}" uses an absolute path.`);
  }
  const segments = name.split('/').filter((segment, index, all) => segment !== '' || index < all.length - 1);
  for (const segment of segments) {
    const unsafe =
      segment === '..' || segment === '.' || segment === '' || /[<>:"|?*\u0000-\u001f]/.test(segment) || /[. ]$/.test(segment);
    // Device names would be opened as devices on Windows.
    if (unsafe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) {
      throw new ZipError(`The archive entry "${raw.slice(0, 80)}" has an unsafe path.`);
    }
  }
  if (segments.length === 0) throw new ZipError('The archive has an entry with an invalid name.');
  return segments.join('/') + (name.endsWith('/') ? '/' : '');
}

export function readZip(buffer: Buffer, limits: ZipLimits = {}): ZipEntry[] {
  const maxEntries = limits.maxEntries ?? 5000;
  const maxTotalBytes = limits.maxTotalBytes ?? 200 * 1024 * 1024;
  const maxEntryBytes = limits.maxEntryBytes ?? 100 * 1024 * 1024;

  // The end of central directory record sits at the end, before an optional comment.
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 22 - 0xffff); offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('The file is not a ZIP archive.');
  const disk = buffer.readUInt16LE(eocd + 4);
  const count = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (disk !== 0 || count !== buffer.readUInt16LE(eocd + 8)) throw new ZipError('Multi-disk archives are not supported.');
  if (count === 0xffff || directoryOffset === 0xffffffff || directorySize === 0xffffffff) {
    throw new ZipError('ZIP64 archives are not supported.');
  }
  if (count > maxEntries) throw new ZipError(`The archive has more than ${maxEntries} entries.`);
  if (directoryOffset + directorySize > eocd) throw new ZipError('The archive is corrupt.');

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipError('The archive is corrupt.');
    }
    const madeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const checksum = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1) throw new ZipError('Encrypted archives are not supported.');
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('ZIP64 archives are not supported.');
    }
    if (method !== 0 && method !== 8) throw new ZipError(`Unsupported compression method ${method}.`);
    // Unix archives store the file mode in the high word; refuse symbolic links.
    if (madeBy >> 8 === 3 && ((externalAttributes >>> 16) & 0xf000) === 0xa000) {
      throw new ZipError('Archives with symbolic links are not supported.');
    }
    const name = safeEntryName(rawName);
    const directory = name.endsWith('/');
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ZipError(`The archive lists "${name}" more than once.`);
    seen.add(key);
    if (size > maxEntryBytes) throw new ZipError(`The archive entry "${name}" is too large.`);
    total += size;
    if (total > maxTotalBytes) throw new ZipError('The archive is too large once extracted.');

    entries.push({
      name,
      directory,
      compressedSize,
      size,
      read: () => {
        if (directory) return Buffer.alloc(0);
        if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
          throw new ZipError('The archive is corrupt.');
        }
        const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
        if (start + compressedSize > buffer.length) throw new ZipError('The archive is corrupt.');
        const raw = buffer.subarray(start, start + compressedSize);
        let data: Buffer;
        try {
          // The declared size caps the output, which defuses decompression bombs.
          data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
        } catch {
          throw new ZipError(`The archive entry "${name}" could not be decompressed.`);
        }
        if (data.length !== size || crc32(data) !== checksum) {
          throw new ZipError(`The archive entry "${name}" is corrupt.`);
        }
        return data;
      },
    });
  }
  return entries;
}

/**
 * Builds an archive in memory. Entries are deflated when that makes them
 * smaller. Names go through the same validation as on the way in.
 */
export function createZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  if (files.length >= 0xffff) throw new ZipError('Too many files for one archive.');
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(safeEntryName(file.name), 'utf8');
    const deflated = deflateRawSync(file.data);
    const method = deflated.length < file.data.length ? 8 : 0;
    const body = method === 8 ? deflated : file.data;
    const checksum = crc32(file.data);
    if (file.data.length >= 0xffffffff || offset + body.length >= 0xffffffff) throw new ZipError('The archive would be too large.');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    // Bit 11: names are UTF-8.
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    // 1980-01-01, the earliest date the format can express.
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    parts.push(local, name, body);
    directory.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directorySize = directory.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIGNATURE, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

/**
 * Extracts an archive into `targetDir` (which must be empty or new). When
 * `stripCommonRoot` is set and every entry lives below one top-level folder,
 * that folder is dropped. Returns the relative paths of the files written.
 */
export async function extractZip(
  buffer: Buffer,
  targetDir: string,
  options: ZipLimits & { stripCommonRoot?: boolean } = {},
): Promise<string[]> {
  const entries = readZip(buffer, options);
  let strip = '';
  if (options.stripCommonRoot) {
    const roots = new Set(entries.map((entry) => entry.name.split('/')[0] as string));
    const [root] = [...roots];
    if (roots.size === 1 && root && entries.every((entry) => entry.name.startsWith(`${root}/`))) strip = `${root}/`;
  }
  const base = path.resolve(targetDir);
  await mkdir(base, { recursive: true });
  const written: string[] = [];
  for (const entry of entries) {
    const relative = entry.name.slice(strip.length);
    if (!relative) continue;
    const full = path.resolve(base, ...relative.split('/').filter(Boolean));
    // Belt and braces: names were validated, but never write outside the target.
    if (full !== base && !full.startsWith(base + path.sep)) throw new ZipError(`The archive entry "${entry.name}" has an unsafe path.`);
    if (entry.directory) {
      await mkdir(full, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, entry.read(), { flag: 'wx' });
    written.push(relative);
  }
  return written;
}
