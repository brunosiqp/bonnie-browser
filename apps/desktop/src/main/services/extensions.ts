import { net, type Extension, type Session } from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { CrxError, MAX_CRX_BYTES } from './crx3';
import { extensionIdFromManifestKey, installErrorMessage, unpackVerifiedPackage, type UnpackedPackage } from './extension-package';
import { VerifiedExtensions, matchesVerifiedRecord } from './extension-records';

export interface InstalledExtension {
  id: string;
  name: string;
  version: string;
  description: string;
}

const STORE_ID = /^[a-p]{32}$/;
/** Packages are unpacked next to their final place under a name that is never loaded. */
const STAGING_PREFIX = '.incoming-';

/** Extracts the 32-letter extension ID from a store URL or returns the ID itself. */
export function parseExtensionId(input: string): string | null {
  const text = input.trim();
  if (STORE_ID.test(text)) return text;
  const match = /\/([a-p]{32})(?:[/?#]|$)/.exec(text);
  return match ? match[1]! : null;
}

/** Reads a response body into memory and gives up as soon as it grows past `maxBytes`. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const tooLarge = (): Error => new Error('The extension package is too large. The extension was not installed.');
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) throw tooLarge();
  if (!response.body) throw new Error('The store returned an empty response for this extension.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export class ExtensionManager {
  private readonly verified: VerifiedExtensions;

  constructor(
    private readonly dir: string,
    private readonly session: Session,
    private readonly log: (message: string) => void,
  ) {
    mkdirSync(dir, { recursive: true });
    this.verified = new VerifiedExtensions(dir);
  }

  /** Loads every extension stored on disk. Called once at start-up. */
  async loadAll(reinstall?: { chromiumVersion: string }): Promise<void> {
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(STAGING_PREFIX)) {
        // Left behind by an install that was interrupted: never verified to the end, never loaded.
        rmSync(join(this.dir, entry.name), { recursive: true, force: true });
        continue;
      }
      if (!STORE_ID.test(entry.name)) continue;
      const folder = join(this.dir, entry.name);
      const target = this.resolve(folder);
      if (!target) continue;
      if (target === folder && !this.isVerifiedCopy(folder, entry.name)) {
        // A store package from a version that did not verify signatures. It is not loaded;
        // a verified copy replaces it when the store can be reached.
        this.log(`extension ${entry.name}: stored copy was never verified and is not loaded`);
        if (reinstall) {
          void this.installFromStore(entry.name, reinstall.chromiumVersion).then(
            () => this.log(`extension ${entry.name}: replaced by a verified copy`),
            (error) => this.log(`extension ${entry.name}: could not be replaced by a verified copy: ${String(error)}`),
          );
        }
        continue;
      }
      await this.session.extensions.loadExtension(target, { allowFileAccess: false }).catch((error) => this.log(`extension ${entry.name}: ${String(error)}`));
    }
  }

  /**
   * A stored copy counts as verified only when a verified install of this browser recorded it
   * in the list kept outside the extension folders. What the folder itself contains proves
   * nothing: a copy from a version that did not check signatures may carry any manifest. The
   * manifest must still match the record (same version, a key that stands for the folder name).
   */
  private isVerifiedCopy(folder: string, id: string): boolean {
    const record = this.verified.get(id);
    if (!record) return false;
    try {
      const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as { key?: unknown; version?: unknown };
      return matchesVerifiedRecord(record, manifest) && extensionIdFromManifestKey(manifest.key) === id;
    } catch {
      return false;
    }
  }

  private resolve(path: string): string | null {
    const link = join(path, 'unpacked-path.txt');
    // Only a folder without a manifest of its own is a pointer to an unpacked extension; a
    // stored package cannot turn itself into one by shipping a file of that name.
    const pointer = existsSync(link) && !existsSync(join(path, 'manifest.json'));
    const target = pointer ? readFileSync(link, 'utf8').trim() : path;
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
    const url = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${encodeURIComponent(chromiumVersion)}&acceptformat=crx3&x=${encodeURIComponent(`id=${id}&uc`)}`;
    const response = await net.fetch(url);
    if (!response.ok) throw new Error(`The store returned ${response.status} for this extension.`);
    const crx = await readCapped(response, MAX_CRX_BYTES);

    // The package is verified in memory and the verified bytes are what gets unpacked:
    // nothing is read back from disk in between. The staging directory is removed on failure.
    const staging = join(this.dir, `${STAGING_PREFIX}${randomBytes(8).toString('hex')}`);
    let unpacked: UnpackedPackage;
    try {
      unpacked = unpackVerifiedPackage(crx, staging, { expectedId: id });
    } catch (error) {
      if (!(error instanceof CrxError)) throw error;
      this.log(`extension ${id}: package refused (${error.code}): ${error.message}`);
      throw new Error(installErrorMessage(error));
    }

    const target = join(this.dir, id);
    try {
      // An older copy may be loaded from the same place, possibly under another ID.
      for (const loaded of this.session.extensions.getAllExtensions()) {
        if (loaded.id === id || resolvePath(loaded.path) === resolvePath(target)) this.session.extensions.removeExtension(loaded.id);
      }
      // The record goes first: between here and the new one, the folder counts as unverified.
      this.verified.remove(id);
      rmSync(target, { recursive: true, force: true });
      renameSync(staging, target);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }

    let extension: Extension;
    try {
      extension = await this.session.extensions.loadExtension(target, { allowFileAccess: false });
    } catch (error) {
      rmSync(target, { recursive: true, force: true });
      throw error;
    }
    if (extension.id !== id) {
      this.session.extensions.removeExtension(extension.id);
      rmSync(target, { recursive: true, force: true });
      this.log(`extension ${id}: loaded as ${extension.id}, which is not the verified ID`);
      throw new Error('The package does not belong to the requested extension. The extension was not installed.');
    }
    // Written only here, after the signatures were checked and the browser loaded the copy under the verified ID.
    this.verified.set(id, { version: unpacked.version, sha256: createHash('sha256').update(crx).digest('hex'), installedAt: new Date().toISOString() });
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
    // Copies installed before packages carried their key were loaded under an ID derived from
    // their path, so the folder name is not the ID: remove the folder the extension came from too.
    const path = this.session.extensions.getExtension(id)?.path;
    this.session.extensions.removeExtension(id);
    this.verified.remove(id);
    rmSync(join(this.dir, id), { recursive: true, force: true });
    if (path && resolvePath(dirname(path)) === resolvePath(this.dir)) rmSync(path, { recursive: true, force: true });
  }
}
