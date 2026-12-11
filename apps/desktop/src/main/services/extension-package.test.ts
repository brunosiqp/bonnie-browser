import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCrx, buildZip, ecKey, rsaKey, type ZipFile } from './crx-fixtures';
import { CrxError, bytesToExtensionAlphabet, type CrxErrorCode } from './crx3';
import { extensionIdFromManifestKey, installErrorMessage, unpackVerifiedPackage } from './extension-package';
import { ArchiveError, extractArchive, safeEntryName } from './extension-zip';

const developer = rsaKey();
const other = rsaKey();
const publisher = ecKey();
const developerId = bytesToExtensionAlphabet(developer.hash.subarray(0, 16));
const pin = publisher.hash.toString('hex');
const manifest = { manifest_version: 3, name: 'Sample', version: '1.2.3' };

let root = '';
let target = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bonnie-crx-'));
  target = join(root, 'unpacked');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function packageWith(files: ZipFile[], keys = [developer, publisher]): Buffer {
  return buildCrx({ keys, archive: buildZip(files) });
}

function manifestFile(value: unknown): ZipFile {
  return { name: 'manifest.json', data: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)) };
}

function refusal(run: () => unknown): CrxErrorCode {
  try {
    run();
  } catch (error) {
    if (error instanceof CrxError) return error.code;
    throw error;
  }
  throw new Error('The package was accepted.');
}

describe('unpackVerifiedPackage', () => {
  it('unpacks a verified package and writes the developer key into the manifest', () => {
    const crx = packageWith([manifestFile(manifest), { name: 'js/', data: Buffer.alloc(0) }, { name: 'js/background.js', data: Buffer.from('void 0;'.repeat(50)), deflate: true }]);
    const result = unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin });
    expect(result).toEqual({ id: developerId, name: 'Sample', version: '1.2.3' });
    expect(readFileSync(join(target, 'js', 'background.js'), 'utf8')).toBe('void 0;'.repeat(50));
    const written = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(written).toMatchObject(manifest);
    expect(written['key']).toBe(developer.publicKey.toString('base64'));
    expect(extensionIdFromManifestKey(written['key'])).toBe(developerId);
  });

  it('keeps a manifest key that belongs to the verified extension', () => {
    const crx = packageWith([manifestFile({ ...manifest, key: developer.publicKey.toString('base64') })]);
    unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin });
    const written = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(extensionIdFromManifestKey(written['key'])).toBe(developerId);
  });

  it('refuses a manifest key that belongs to another extension and leaves nothing behind', () => {
    for (const key of [other.publicKey.toString('base64'), '', 42, 'not base64 !']) {
      const crx = packageWith([manifestFile({ ...manifest, key }), { name: 'a.js', data: Buffer.from('1') }]);
      expect(refusal(() => unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('id-mismatch');
      expect(existsSync(target)).toBe(false);
    }
  });

  it('reads manifests with a byte order mark and comments', () => {
    const text = '\uFEFF// build 7\n{ "manifest_version": 3, /* note */ "name": "Has // inside \\" quotes", "version": "2.0" }';
    const crx = packageWith([manifestFile(text)]);
    const result = unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin });
    expect(result.name).toBe('Has // inside " quotes');
    expect(result.version).toBe('2.0');
  });

  it('refuses a package without a usable manifest', () => {
    expect(refusal(() => unpackVerifiedPackage(packageWith([{ name: 'a.js', data: Buffer.from('1') }]), target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('manifest');
    expect(existsSync(target)).toBe(false);
    expect(refusal(() => unpackVerifiedPackage(packageWith([manifestFile('{ nope')]), target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('manifest');
    expect(refusal(() => unpackVerifiedPackage(packageWith([manifestFile('[]')]), target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('manifest');
    expect(existsSync(target)).toBe(false);
  });

  it('writes nothing when the signature is not valid', () => {
    const crx = packageWith([manifestFile(manifest)]);
    crx[crx.length - 30] = (crx[crx.length - 30] as number) ^ 0xff;
    expect(refusal(() => unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('signature');
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it('writes nothing when the package is another extension or lacks the publisher proof', () => {
    const crx = packageWith([manifestFile(manifest)], [other, publisher]);
    expect(refusal(() => unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('id-mismatch');
    const unsigned = packageWith([manifestFile(manifest)], [developer]);
    expect(refusal(() => unpackVerifiedPackage(unsigned, target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('publisher');
    expect(refusal(() => unpackVerifiedPackage(unsigned, target, { expectedId: developerId }))).toBe('publisher');
    expect(readdirSync(root)).toEqual([]);
  });

  it('removes what was unpacked when a signed archive is unsafe', () => {
    const escaping = packageWith([manifestFile(manifest), { name: '../outside.txt', data: Buffer.from('x') }]);
    expect(refusal(() => unpackVerifiedPackage(escaping, target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('archive');
    expect(readdirSync(root)).toEqual([]);
    const link = packageWith([manifestFile(manifest), { name: 'link', data: Buffer.from('/etc/passwd'), mode: 0o120777 }]);
    expect(refusal(() => unpackVerifiedPackage(link, target, { expectedId: developerId, publisherKeyHash: pin }))).toBe('archive');
    expect(readdirSync(root)).toEqual([]);
  });

  it('never unpacks over a directory that already exists', () => {
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'keep');
    const crx = packageWith([manifestFile(manifest)]);
    expect(() => unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin })).toThrow();
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('applies the archive limits', () => {
    const crx = packageWith([manifestFile(manifest), { name: 'a.js', data: Buffer.from('1') }, { name: 'b.js', data: Buffer.from('2') }]);
    expect(refusal(() => unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin, limits: { maxEntries: 2 } }))).toBe('archive');
    expect(refusal(() => unpackVerifiedPackage(crx, target, { expectedId: developerId, publisherKeyHash: pin, limits: { maxTotalBytes: 10 } }))).toBe('archive');
    expect(readdirSync(root)).toEqual([]);
  });

  it('has a message for every refusal', () => {
    expect(installErrorMessage(new CrxError('signature', 'x'))).toBe('The package signature is not valid. The extension was not installed.');
    for (const code of ['format', 'signature', 'id-mismatch', 'publisher', 'manifest', 'archive'] as const) {
      expect(installErrorMessage(new CrxError(code, 'x'))).toMatch(/The extension was not installed\.$/);
    }
  });
});

describe('extractArchive', () => {
  it('extracts stored and deflated entries', () => {
    const zip = buildZip([
      { name: 'a.txt', data: Buffer.from('plain') },
      { name: 'dir/b.txt', data: Buffer.from('b'.repeat(4000)), deflate: true },
      { name: 'empty/' },
    ]);
    expect(extractArchive(zip, target)).toBe(2);
    expect(readFileSync(join(target, 'a.txt'), 'utf8')).toBe('plain');
    expect(readFileSync(join(target, 'dir', 'b.txt'), 'utf8')).toBe('b'.repeat(4000));
    expect(existsSync(join(target, 'empty'))).toBe(true);
  });

  it('refuses names that leave the target directory before writing anything', () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '/abs.txt', 'C:/abs.txt', '..\\evil.txt', 'a//b', 'nul', 'a/con.txt', 'trailing.', 'a\u0000b']) {
      const zip = buildZip([{ name: 'ok.txt', data: Buffer.from('ok') }, { name, data: Buffer.from('x') }]);
      expect(() => extractArchive(zip, target), name).toThrow(ArchiveError);
      expect(existsSync(join(target, 'ok.txt')), name).toBe(false);
    }
    expect(existsSync(join(root, 'evil.txt'))).toBe(false);
  });

  it('refuses symbolic links and special files', () => {
    for (const mode of [0o120777, 0o020644, 0o010644, 0o060644, 0o140644]) {
      const zip = buildZip([{ name: 'entry', data: Buffer.from('target'), mode }]);
      expect(() => extractArchive(zip, target)).toThrow(/links or special files/);
    }
    expect(extractArchive(buildZip([{ name: 'run.sh', data: Buffer.from('#!'), mode: 0o100755 }]), target)).toBe(1);
  });

  it('refuses names that differ only by case and repeated names', () => {
    expect(() => extractArchive(buildZip([{ name: 'A.txt', data: Buffer.from('1') }, { name: 'a.txt', data: Buffer.from('2') }]), target)).toThrow(/more than once/);
  });

  it('enforces the entry count and size limits', () => {
    const files = [1, 2, 3].map((n) => ({ name: `${n}.txt`, data: Buffer.alloc(100, n) }));
    expect(() => extractArchive(buildZip(files), target, { maxEntries: 2 })).toThrow(/more than 2 entries/);
    expect(() => extractArchive(buildZip(files), target, { maxTotalBytes: 250 })).toThrow(/too large once extracted/);
    expect(() => extractArchive(buildZip(files), target, { maxEntryBytes: 99 })).toThrow(/too large/);
  });

  it('does not inflate past the declared size', () => {
    const bomb = buildZip([{ name: 'bomb.bin', data: Buffer.alloc(1024 * 1024), deflate: true, declaredSize: 16 }]);
    expect(() => extractArchive(bomb, target)).toThrow(ArchiveError);
    expect(existsSync(join(target, 'bomb.bin'))).toBe(false);
  });

  it('refuses corrupt content and files that are not archives', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('content') }]);
    zip[30 + 5 + 2] = (zip[30 + 5 + 2] as number) ^ 0x01;
    expect(() => extractArchive(zip, target)).toThrow(/corrupt/);
    expect(() => extractArchive(Buffer.from('this is not an archive at all'), target)).toThrow(/not a ZIP/);
    expect(() => extractArchive(Buffer.alloc(4), target)).toThrow(/not a ZIP/);
  });

  it('validates entry names', () => {
    expect(safeEntryName('a\\b/c.txt')).toBe('a/b/c.txt');
    expect(safeEntryName('_locales/en/')).toBe('_locales/en/');
    expect(() => safeEntryName('')).toThrow(ArchiveError);
    expect(() => safeEntryName('a/./b')).toThrow(ArchiveError);
  });
});
