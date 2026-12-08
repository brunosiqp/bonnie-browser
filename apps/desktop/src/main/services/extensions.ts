import { net, type Session } from 'electron';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export interface InstalledExtension {
  id: string;
  name: string;
  version: string;
  description: string;
}

const STORE_ID = /^[a-p]{32}$/;

/** Extracts the 32-letter extension ID from a store URL or returns the ID itself. */
export function parseExtensionId(input: string): string | null {
  const text = input.trim();
  if (STORE_ID.test(text)) return text;
  const match = /\/([a-p]{32})(?:[/?#]|$)/.exec(text);
  return match ? match[1]! : null;
}

/** Returns the ZIP payload of a CRX2 or CRX3 package. */
export function crxToZip(crx: Buffer): Buffer {
  if (crx.subarray(0, 4).toString('latin1') !== 'Cr24') {
    if (crx.readUInt32LE(0) === 0x04034b50) return crx;
    throw new Error('Not an extension package');
  }
  const version = crx.readUInt32LE(4);
  if (version === 3) return crx.subarray(12 + crx.readUInt32LE(8));
  if (version === 2) return crx.subarray(16 + crx.readUInt32LE(8) + crx.readUInt32LE(12));
  throw new Error(`Unsupported package version ${version}`);
}

/** Minimal ZIP reader (stored and deflated entries), enough for extension packages. */
export function unzip(zip: Buffer, targetDir: string): number {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Corrupt archive');
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const root = normalize(targetDir + sep);
  let written = 0;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt archive directory');
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;
    const destination = normalize(join(targetDir, name));
    if (!destination.startsWith(root)) throw new Error('Archive entry escapes the target directory');
    if (name.endsWith('/')) {
      mkdirSync(destination, { recursive: true });
      continue;
    }
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null;
    if (!data) throw new Error(`Unsupported compression method ${method}`);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, data);
    written++;
  }
  return written;
}

export class ExtensionManager {
  constructor(
    private readonly dir: string,
    private readonly session: Session,
    private readonly log: (message: string) => void,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Loads every extension stored on disk. Called once at start-up. */
  async loadAll(): Promise<void> {
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const target = this.resolve(join(this.dir, entry.name));
      if (!target) continue;
      await this.session.extensions.loadExtension(target, { allowFileAccess: false }).catch((error) => this.log(`extension ${entry.name}: ${String(error)}`));
    }
  }

  private resolve(path: string): string | null {
    const link = join(path, 'unpacked-path.txt');
    const target = existsSync(link) ? readFileSync(link, 'utf8').trim() : path;
    return existsSync(join(target, 'manifest.json')) ? target : null;
  }

  list(): InstalledExtension[] {
    return this.session.extensions.getAllExtensions().map((extension) => ({
      id: extension.id,
      name: extension.name,
      version: extension.version,
      description: String((extension.manifest as { description?: string }).description ?? ''),
    }));
  }

  async installFromStore(input: string, chromiumVersion: string): Promise<string> {
    const id = parseExtensionId(input);
    if (!id) throw new Error('Enter a Chrome Web Store address or a 32-letter extension ID.');
    const url = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${encodeURIComponent(chromiumVersion)}&acceptformat=crx2,crx3&x=${encodeURIComponent(`id=${id}&uc`)}`;
    const response = await net.fetch(url);
    if (!response.ok) throw new Error(`The store returned ${response.status} for this extension.`);
    const target = join(this.dir, id);
    rmSync(target, { recursive: true, force: true });
    unzip(crxToZip(Buffer.from(await response.arrayBuffer())), target);
    const extension = await this.session.extensions.loadExtension(target, { allowFileAccess: false });
    return extension.name;
  }

  async loadUnpacked(path: string): Promise<string> {
    if (!existsSync(join(path, 'manifest.json'))) throw new Error('The folder does not contain a manifest.json file.');
    const extension = await this.session.extensions.loadExtension(path, { allowFileAccess: false });
    const marker = join(this.dir, extension.id);
    mkdirSync(marker, { recursive: true });
    writeFileSync(join(marker, 'unpacked-path.txt'), path);
    return extension.name;
  }

  remove(id: string): void {
    this.session.extensions.removeExtension(id);
    rmSync(join(this.dir, id), { recursive: true, force: true });
  }
}
