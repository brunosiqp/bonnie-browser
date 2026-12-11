import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  checksumFileNames,
  checksumLine,
  checksumText,
  finalizeRelease,
  manifestFileNames,
  readManifest,
  updateManifest,
  verifyBlockMap,
  verifyRelease,
  writeBlockMap,
  writeChecksums,
} from './finalize-signed.mjs';

const VERSION = '1.2.3';
const INSTALLER = `Bonnie-Setup-${VERSION}-x64.exe`;
const PORTABLE = `Bonnie-Portable-${VERSION}-x64.exe`;
const SBOM = `Bonnie-${VERSION}-sbom.cdx.json`;
const RELEASE_DATE = '2026-12-11T03:42:35.508Z';

const sha512 = (file) => createHash('sha512').update(readFileSync(file)).digest('base64');
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** latest.yml as electron-builder writes it for the NSIS installer. */
const manifestText = (name, digest, size) =>
  `version: ${VERSION}\nfiles:\n  - url: ${name}\n    sha512: ${digest}\n    size: ${size}\npath: ${name}\nsha512: ${digest}\nreleaseDate: '${RELEASE_DATE}'\n`;

/** SHA256SUMS.txt as build-release.mjs wrote it before the code was shared. */
function referenceChecksums(directory, version) {
  const wanted = (name) => name.includes(`-${version}-`) || name === 'latest.yml';
  const files = readdirSync(directory).filter((name) => wanted(name) && /\.(exe|blockmap|yml|json)$/.test(name)).sort();
  const lines = files.map((name) => `${createHash('sha256').update(readFileSync(join(directory, name))).digest('hex')}  ${name}`);
  return `${lines.join('\n')}\n`;
}

/** A release directory with fake unsigned artifacts, in the state build-release.mjs leaves it. */
async function fakeRelease(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bonnie-finalize-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const installer = join(directory, INSTALLER);
  writeFileSync(installer, randomBytes(300_000));
  writeFileSync(join(directory, PORTABLE), randomBytes(120_000));
  writeFileSync(join(directory, SBOM), '{"bomFormat":"CycloneDX"}');
  // Files of an older version and files that are never attached stay out of the checksums.
  writeFileSync(join(directory, 'Bonnie-Setup-1.2.2-x64.exe'), randomBytes(1000));
  writeFileSync(join(directory, 'builder-debug.yml'), 'x: 1\n');
  writeFileSync(join(directory, 'latest.yml'), manifestText(INSTALLER, sha512(installer), statSync(installer).size));
  await writeBlockMap(installer);
  await writeChecksums(directory, VERSION);
  return directory;
}

/** What a signing service does as far as this script is concerned: the file grows and changes. */
const fakeSign = (file) => appendFileSync(file, Buffer.concat([Buffer.from('FAKE-SIGNATURE'), randomBytes(9000)]));

const snapshot = (directory) => Object.fromEntries(readdirSync(directory).sort().map((name) => [name, sha256(join(directory, name))]));

test('the manifest edit changes the digests and nothing else', () => {
  const before = manifestText(INSTALLER, Buffer.alloc(64, 1).toString('base64'), 100);
  const digest = Buffer.alloc(64, 2).toString('base64');
  const after = updateManifest(before, { [INSTALLER]: { sha512: digest, size: 250 } });
  assert.equal(after, manifestText(INSTALLER, digest, 250));
  const manifest = readManifest(after);
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.releaseDate, RELEASE_DATE);
  assert.equal(manifest.path, INSTALLER);
  assert.equal(manifest.sha512, digest);
  assert.deepEqual(manifest.files, [{ name: INSTALLER, sha512: digest, size: 250, blockMapSize: undefined }]);
});

test('a manifest that is already right comes back byte for byte', () => {
  const digest = Buffer.alloc(64, 3).toString('base64');
  const text = manifestText(INSTALLER, digest, 119476778);
  assert.equal(updateManifest(text, { [INSTALLER]: { sha512: digest, size: 119476778 } }), text);
});

test('the manifest edit keeps keys it does not know and repairs the top-level fields', () => {
  const stale = Buffer.alloc(64, 4).toString('base64');
  const digest = Buffer.alloc(64, 5).toString('base64');
  const text = `version: ${VERSION}\nfiles:\n  - url: ${INSTALLER}\n    sha512: ${stale}\n    size: 1\n    isAdminRightsRequired: true\npath: other.exe\nsha512: ${stale}\nreleaseNotes: hello\nreleaseDate: '${RELEASE_DATE}'\n`;
  const after = updateManifest(text, { [INSTALLER]: { sha512: digest, size: 2 }, 'other.exe': { sha512: stale, size: 1 } });
  assert.match(after, /^ {4}isAdminRightsRequired: true$/m);
  assert.match(after, /^releaseNotes: hello$/m);
  assert.match(after, new RegExp(`^releaseDate: '${RELEASE_DATE}'$`, 'm'));
  assert.match(after, new RegExp(`^path: ${INSTALLER.replaceAll('.', '\\.')}$`, 'm'));
  assert.equal(after.includes(stale), false);
});

test('the manifest edit refuses what it cannot describe', () => {
  const digest = Buffer.alloc(64, 6).toString('base64');
  const text = manifestText(INSTALLER, digest, 10);
  assert.throws(() => updateManifest(text, {}), /no digest was given/);
  assert.throws(() => updateManifest(text, { [INSTALLER]: { sha512: 'short', size: 10 } }), /not 64 bytes/);
  assert.throws(() => updateManifest(text, { [INSTALLER]: { sha512: digest, size: 0 } }), /positive integer/);
  assert.throws(() => updateManifest(text.replace('    size: 10\n', '    size: 10\n    blockMapSize: 5\n'), { [INSTALLER]: { sha512: digest, size: 10 } }), /embedded block map/);
  assert.throws(() => manifestFileNames(manifestText(`sub/${INSTALLER}`, digest, 10)), /file name next to the manifest/);
  assert.throws(() => manifestFileNames('version: 1.0.0\nfiles: []\n'), /lists no files/);
  assert.throws(() => manifestFileNames(`files:\n  - url: a.exe\n`), /no version/);
  assert.throws(() => manifestFileNames('version: [1'), /not valid YAML/);
});

test('the checksum list covers the release files of the version, sorted, in the sha256sum format', () => {
  const names = ['SHA256SUMS.txt', 'latest.yml', PORTABLE, INSTALLER, `${INSTALLER}.blockmap`, SBOM, 'Bonnie-Setup-1.2.2-x64.exe', 'builder-debug.yml', 'notes.md', 'win-unpacked'];
  assert.deepEqual(checksumFileNames(names, VERSION), [SBOM, PORTABLE, INSTALLER, `${INSTALLER}.blockmap`, 'latest.yml']);
  assert.equal(checksumText([checksumLine('ab'.repeat(32), 'a.exe'), checksumLine('cd'.repeat(32), 'latest.yml')]), `${'ab'.repeat(32)}  a.exe\n${'cd'.repeat(32)}  latest.yml\n`);
});

test('after a signer changes the installer, the manifest, the block map and the checksums match it', async (t) => {
  const directory = await fakeRelease(t);
  const installer = join(directory, INSTALLER);
  const unsigned = { sha512: sha512(installer), size: statSync(installer).size, blockMap: readFileSync(`${installer}.blockmap`) };
  // Before signing, the directory is consistent.
  await verifyRelease(directory);

  fakeSign(installer);
  fakeSign(join(directory, PORTABLE));
  // After signing and before finalizing, it is not.
  await assert.rejects(verifyRelease(directory), /does not match the file/);

  const report = await finalizeRelease(directory);
  assert.equal(report.manifestChanged, true);
  assert.equal(report.version, VERSION);

  const manifest = readManifest(readFileSync(join(directory, 'latest.yml'), 'utf8'));
  const signed = { sha512: sha512(installer), size: statSync(installer).size };
  assert.notEqual(signed.sha512, unsigned.sha512);
  assert.equal(signed.size, unsigned.size + 9014);
  assert.deepEqual(manifest.files, [{ name: INSTALLER, sha512: signed.sha512, size: signed.size, blockMapSize: undefined }]);
  assert.equal(manifest.path, INSTALLER);
  assert.equal(manifest.sha512, signed.sha512);
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.releaseDate, RELEASE_DATE);
  assert.equal(readFileSync(join(directory, 'latest.yml'), 'utf8'), manifestText(INSTALLER, signed.sha512, signed.size));

  // The block map is new, and it has the form the updater reads.
  const blockMapBytes = readFileSync(`${installer}.blockmap`);
  assert.equal(blockMapBytes.equals(unsigned.blockMap), false);
  const blockMap = JSON.parse(gunzipSync(blockMapBytes).toString());
  assert.equal(blockMap.version, '2');
  assert.equal(blockMap.files.length, 1);
  assert.equal(blockMap.files[0].name, 'file');
  assert.equal(blockMap.files[0].offset, 0);
  assert.equal(blockMap.files[0].checksums.length, blockMap.files[0].sizes.length);
  assert.ok(blockMap.files[0].sizes.length > 1);
  assert.equal(blockMap.files[0].sizes.reduce((sum, size) => sum + size, 0), signed.size);
  for (const checksum of blockMap.files[0].checksums) assert.equal(Buffer.from(checksum, 'base64').length, 18);
  assert.equal(verifyBlockMap(installer), blockMap.files[0].sizes.length);
  assert.equal(report.files[0].blocks, blockMap.files[0].sizes.length);

  // The checksums are the ones build-release.mjs would write for the signed files.
  const checksums = readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(checksums, referenceChecksums(directory, VERSION));
  assert.deepEqual(
    checksums.trimEnd().split('\n'),
    [SBOM, PORTABLE, INSTALLER, `${INSTALLER}.blockmap`, 'latest.yml'].map((name) => `${sha256(join(directory, name))}  ${name}`),
  );
});

test('a second run changes nothing', async (t) => {
  const directory = await fakeRelease(t);
  fakeSign(join(directory, INSTALLER));
  await finalizeRelease(directory);
  const first = snapshot(directory);
  const report = await finalizeRelease(directory);
  assert.equal(report.manifestChanged, false);
  assert.deepEqual(snapshot(directory), first);
});

test('an unsigned build is left as electron-builder wrote it', async (t) => {
  const directory = await fakeRelease(t);
  const before = snapshot(directory);
  const report = await finalizeRelease(directory);
  assert.equal(report.manifestChanged, false);
  assert.deepEqual(snapshot(directory), before);
});

test('a file named in the manifest and missing from the directory stops the run before anything is written', async (t) => {
  const directory = await fakeRelease(t);
  rmSync(join(directory, INSTALLER));
  const before = snapshot(directory);
  await assert.rejects(finalizeRelease(directory), new RegExp(`names ${INSTALLER.replaceAll('.', '\\.')}, which is not in`));
  await assert.rejects(verifyRelease(directory), /which is not in/);
  assert.deepEqual(snapshot(directory), before);

  rmSync(join(directory, 'latest.yml'));
  await assert.rejects(finalizeRelease(directory), /latest\.yml is not in/);
});

test('the verification notices a file that changed after finalizing', async (t) => {
  const directory = await fakeRelease(t);
  fakeSign(join(directory, INSTALLER));
  await finalizeRelease(directory);
  await verifyRelease(directory);

  // A block map left over from the unsigned installer.
  const blockMapFile = join(directory, `${INSTALLER}.blockmap`);
  const good = readFileSync(blockMapFile);
  writeFileSync(blockMapFile, 'not a block map');
  await assert.rejects(verifyRelease(directory), /not gzip around JSON/);
  writeFileSync(blockMapFile, good);

  // The portable build is only in the checksums.
  fakeSign(join(directory, PORTABLE));
  await assert.rejects(verifyRelease(directory), /SHA256SUMS\.txt does not match/);
  await finalizeRelease(directory);

  fakeSign(join(directory, INSTALLER));
  await assert.rejects(verifyRelease(directory), /sha512 of .* does not match the file/);
});

test('a block map of another file is refused', async (t) => {
  const directory = await fakeRelease(t);
  const installer = join(directory, INSTALLER);
  const stale = `${installer}.blockmap`;
  // Same length, different content: only the checksums of the blocks can tell.
  const bytes = readFileSync(installer);
  bytes[150_000] ^= 0xff;
  writeFileSync(installer, bytes);
  assert.throws(() => verifyBlockMap(installer, stale), /checksum of block \d+ does not match/);
  fakeSign(installer);
  assert.throws(() => verifyBlockMap(installer, stale), /does not match|cover \d+ bytes/);
});

test('the command line finalizes a directory, verifies it, and fails on a missing file', async (t) => {
  const directory = await fakeRelease(t);
  const script = fileURLToPath(new URL('./finalize-signed.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, '--release-dir', directory, ...args], { encoding: 'utf8' });
  fakeSign(join(directory, INSTALLER));

  const stale = run('--check');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /finalize-signed: FAILED/);

  const finalized = run();
  assert.equal(finalized.status, 0, finalized.stderr);
  assert.match(finalized.stdout, new RegExp(`rewrote latest\\.yml for version ${VERSION.replaceAll('.', '\\.')}`));
  assert.equal(run('--check').status, 0);

  rmSync(join(directory, INSTALLER));
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /which is not in/);
});
