// Brings the update metadata back in line with the installer after code signing.
//
//   node tools/release/finalize-signed.mjs [--release-dir release] [--check]
//
// A signature changes the bytes of the installer, so everything derived from those bytes
// is stale once the signed file replaces the unsigned one:
//   - latest.yml       sha512 and size of the installer (the updater refuses a mismatch)
//   - <installer>.blockmap   the block list used for differential downloads
//   - SHA256SUMS.txt   the checksums attached to the release
// This script regenerates the three and then verifies the directory by reading every
// file again. With --check it only verifies and writes nothing.
//
// It refuses to run when a file named in latest.yml is missing.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, openSync, readSync, closeSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { isMap, isSeq, parseDocument } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const MANIFEST_NAME = 'latest.yml';
export const CHECKSUMS_NAME = 'SHA256SUMS.txt';
export const BLOCK_MAP_SUFFIX = '.blockmap';

// ---------------------------------------------------------------- hashing

/** Digest of a file, read as a stream so that a large installer never sits in memory. */
export function hashFile(file, algorithm, encoding) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash(algorithm);
    createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolvePromise(hash.digest(encoding)));
  });
}

/** What the update manifest records about a file: sha512 in base64 and the size in bytes. */
export async function manifestDigest(file) {
  return { sha512: await hashFile(file, 'sha512', 'base64'), size: statSync(file).size };
}

// ---------------------------------------------------------------- update manifest (pure)

function parseManifest(text) {
  const document = parseDocument(text);
  if (document.errors.length > 0) throw new Error(`${MANIFEST_NAME} is not valid YAML: ${document.errors[0].message}`);
  if (!isMap(document.contents)) throw new Error(`${MANIFEST_NAME} is not a mapping`);
  const files = document.get('files');
  if (!isSeq(files) || files.items.length === 0) throw new Error(`${MANIFEST_NAME} lists no files`);
  return document;
}

function plainFileName(value, where) {
  if (typeof value !== 'string' || value === '') throw new Error(`${MANIFEST_NAME}: ${where} is not a file name`);
  if (/[\\/]/.test(value) || value === '.' || value === '..') {
    throw new Error(`${MANIFEST_NAME}: ${where} must be a file name next to the manifest, got ${value}`);
  }
  return value;
}

/** The version, the file names and the recorded digests of an update manifest. */
export function readManifest(text) {
  const document = parseManifest(text);
  const data = document.toJS();
  const version = data.version;
  if (typeof version !== 'string' || version === '') throw new Error(`${MANIFEST_NAME} has no version`);
  const files = data.files.map((entry, index) => {
    if (entry === null || typeof entry !== 'object') throw new Error(`${MANIFEST_NAME}: files[${index}] is not a mapping`);
    return {
      name: plainFileName(entry.url, `files[${index}].url`),
      sha512: entry.sha512,
      size: entry.size,
      blockMapSize: entry.blockMapSize,
    };
  });
  const path = data.path === undefined ? undefined : plainFileName(data.path, 'path');
  return { version, files, path, sha512: data.sha512, releaseDate: data.releaseDate };
}

/** Every file the manifest names, without duplicates, in the order of the manifest. */
export function manifestFileNames(text) {
  const manifest = readManifest(text);
  return [...new Set([...manifest.files.map((file) => file.name), ...(manifest.path ? [manifest.path] : [])])];
}

/**
 * The manifest with the digests of the files as they are now.
 *
 * `digests` maps a file name to `{ sha512, size }`. Each entry of `files` gets its sha512
 * and size; the top-level `path` and `sha512`, which older updaters read, follow the first
 * entry. Nothing else changes: version, releaseDate, any other key, the order of the keys
 * and the quoting stay as they were, so a manifest that is already right comes back
 * byte for byte.
 */
export function updateManifest(text, digests) {
  const document = parseManifest(text);
  const manifest = readManifest(text);
  manifest.files.forEach((file, index) => {
    if (file.blockMapSize !== undefined) {
      // A block map appended to the file itself does not survive signing; this project ships
      // the block map as a separate file.
      throw new Error(`${MANIFEST_NAME}: ${file.name} carries an embedded block map (blockMapSize), which is not supported`);
    }
    const digest = digests[file.name];
    if (!digest) throw new Error(`no digest was given for ${file.name}, which ${MANIFEST_NAME} names`);
    if (typeof digest.sha512 !== 'string' || Buffer.from(digest.sha512, 'base64').length !== 64) {
      throw new Error(`the sha512 given for ${file.name} is not 64 bytes in base64`);
    }
    if (!Number.isSafeInteger(digest.size) || digest.size <= 0) throw new Error(`the size given for ${file.name} is not a positive integer`);
    document.setIn(['files', index, 'sha512'], digest.sha512);
    document.setIn(['files', index, 'size'], digest.size);
  });
  const first = manifest.files[0].name;
  document.set('path', first);
  document.set('sha512', digests[first].sha512);
  return document.toString({ lineWidth: 0 });
}

// ---------------------------------------------------------------- checksums

/**
 * The files SHA256SUMS.txt covers: those of this version that are attached to a release,
 * and the update manifest. Pure; `names` is a directory listing.
 */
export function checksumFileNames(names, version) {
  const wanted = (name) => name.includes(`-${version}-`) || name === MANIFEST_NAME;
  return names.filter((name) => wanted(name) && /\.(exe|blockmap|yml|json)$/.test(name)).sort();
}

/** One line of SHA256SUMS.txt, in the format `sha256sum` reads. */
export const checksumLine = (sha256, name) => `${sha256}  ${name}`;

/** The text of SHA256SUMS.txt for the given lines. */
export const checksumText = (lines) => `${lines.join('\n')}\n`;

/** Hashes the release files of `version` in `directory` and returns the lines of SHA256SUMS.txt. */
export async function checksumLines(directory, version) {
  const lines = [];
  for (const name of checksumFileNames(readdirSync(directory), version)) {
    lines.push(checksumLine(await hashFile(join(directory, name), 'sha256', 'hex'), name));
  }
  return lines;
}

/** Writes SHA256SUMS.txt for the release files of `version` and returns its lines. */
export async function writeChecksums(directory, version) {
  const lines = await checksumLines(directory, version);
  writeFileSync(join(directory, CHECKSUMS_NAME), checksumText(lines));
  return lines;
}

// ---------------------------------------------------------------- block map

// electron-builder writes the block map with code of its own library (app-builder-lib,
// targets/blockmap). The same function is used here, so the chunking is the one the
// installed updater already knows. The module is internal to electron-builder: if an upgrade
// moves it, this fails with the message below and the verification further down still
// decides whether a block map is acceptable.
let builderModules;
function loadBuilderModules() {
  if (builderModules) return builderModules;
  try {
    const fromDesktop = createRequire(join(root, 'apps', 'desktop', 'package.json'));
    const fromBuilder = createRequire(fromDesktop.resolve('electron-builder/package.json'));
    const fromLibrary = createRequire(fromBuilder.resolve('app-builder-lib/package.json'));
    const { buildBlockMap } = fromLibrary('./out/targets/blockmap/blockmap.js');
    const { blake2b } = fromLibrary('@noble/hashes/blake2.js');
    if (typeof buildBlockMap !== 'function' || typeof blake2b !== 'function') throw new Error('the expected functions are not exported');
    builderModules = { buildBlockMap, blake2b };
    return builderModules;
  } catch (error) {
    throw new Error(
      `the block map builder of electron-builder cannot be loaded (${error.message}). ` +
        'Run pnpm install, or adapt tools/release/finalize-signed.mjs to the installed electron-builder.',
    );
  }
}

/** Writes `<file>.blockmap` the way electron-builder does for an NSIS installer. */
export async function writeBlockMap(file) {
  const { buildBlockMap } = loadBuilderModules();
  const blockMapFile = `${file}${BLOCK_MAP_SUFFIX}`;
  const info = await buildBlockMap(file, 'gzip', blockMapFile);
  return { blockMapFile, sha512: info.sha512, size: info.size };
}

/**
 * Checks a block map against the file it describes, in the form the updater reads:
 * gzip around JSON, version "2", one entry named "file" at offset 0, and one BLAKE2b
 * checksum of 18 bytes (base64) per block. Every block is read from the file and hashed
 * again. Returns the number of blocks.
 */
export function verifyBlockMap(file, blockMapFile = `${file}${BLOCK_MAP_SUFFIX}`) {
  const { blake2b } = loadBuilderModules();
  const fail = (message) => {
    throw new Error(`${blockMapFile}: ${message}`);
  };
  let blockMap;
  try {
    blockMap = JSON.parse(gunzipSync(readFileSync(blockMapFile)).toString());
  } catch (error) {
    fail(`not gzip around JSON (${error.message})`);
  }
  if (blockMap.version !== '2') fail(`version is ${JSON.stringify(blockMap.version)}, expected "2"`);
  if (!Array.isArray(blockMap.files) || blockMap.files.length !== 1) fail('expected exactly one file entry');
  const [entry] = blockMap.files;
  if (entry.name !== 'file' || entry.offset !== 0) fail('the entry is not named "file" at offset 0');
  const { checksums, sizes } = entry;
  if (!Array.isArray(checksums) || !Array.isArray(sizes) || checksums.length !== sizes.length || sizes.length === 0) {
    fail('checksums and sizes do not pair up');
  }
  const fileSize = statSync(file).size;
  const descriptor = openSync(file, 'r');
  try {
    let position = 0;
    for (let index = 0; index < sizes.length; index += 1) {
      const size = sizes[index];
      if (!Number.isSafeInteger(size) || size <= 0) fail(`block ${index} has size ${size}`);
      if (position + size > fileSize) fail('the blocks run past the end of the file');
      const block = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const count = readSync(descriptor, block, read, size - read, position + read);
        if (count === 0) fail('the file ended inside a block');
        read += count;
      }
      if (Buffer.from(blake2b(block, { dkLen: 18 })).toString('base64') !== checksums[index]) {
        fail(`the checksum of block ${index} does not match the file`);
      }
      position += size;
    }
    if (position !== fileSize) fail(`the blocks cover ${position} bytes, the file has ${fileSize}`);
  } finally {
    closeSync(descriptor);
  }
  return sizes.length;
}

// ---------------------------------------------------------------- the release directory

function requireManifestFiles(directory) {
  const manifestFile = join(directory, MANIFEST_NAME);
  if (!existsSync(manifestFile)) throw new Error(`${MANIFEST_NAME} is not in ${directory}`);
  const text = readFileSync(manifestFile, 'utf8');
  const names = manifestFileNames(text);
  const missing = names.filter((name) => !existsSync(join(directory, name)));
  if (missing.length > 0) throw new Error(`${MANIFEST_NAME} names ${missing.join(', ')}, which ${missing.length > 1 ? 'are' : 'is'} not in ${directory}`);
  return { manifestFile, text, names };
}

/**
 * Verifies a release directory by reading every file again: the manifest against the
 * files it names, each block map against its file, and SHA256SUMS.txt against the
 * release files of the version. Throws on the first difference.
 */
export async function verifyRelease(directory) {
  const { text } = requireManifestFiles(directory);
  const manifest = readManifest(text);
  const blocks = {};
  for (const file of manifest.files) {
    const digest = await manifestDigest(join(directory, file.name));
    if (file.sha512 !== digest.sha512) throw new Error(`${MANIFEST_NAME}: the sha512 of ${file.name} does not match the file`);
    if (file.size !== digest.size) throw new Error(`${MANIFEST_NAME}: the size of ${file.name} is ${file.size}, the file has ${digest.size} bytes`);
    const blockMapFile = join(directory, `${file.name}${BLOCK_MAP_SUFFIX}`);
    if (!existsSync(blockMapFile)) throw new Error(`${file.name}${BLOCK_MAP_SUFFIX} is not in ${directory}`);
    blocks[file.name] = verifyBlockMap(join(directory, file.name), blockMapFile);
  }
  const [first] = manifest.files;
  if (manifest.path !== first.name) throw new Error(`${MANIFEST_NAME}: path is ${manifest.path}, expected ${first.name}`);
  if (manifest.sha512 !== first.sha512) throw new Error(`${MANIFEST_NAME}: the top-level sha512 is not the one of ${first.name}`);

  const checksumsFile = join(directory, CHECKSUMS_NAME);
  if (!existsSync(checksumsFile)) throw new Error(`${CHECKSUMS_NAME} is not in ${directory}`);
  const expected = checksumText(await checksumLines(directory, manifest.version));
  if (readFileSync(checksumsFile, 'utf8') !== expected) throw new Error(`${CHECKSUMS_NAME} does not match the files in ${directory}`);
  return { version: manifest.version, files: manifest.files.map((file) => ({ ...file, blocks: blocks[file.name] })), checksums: expected.trimEnd().split('\n') };
}

/**
 * Regenerates latest.yml, the block maps and SHA256SUMS.txt from the files as they are
 * now, then verifies the directory. Running it again changes nothing.
 */
export async function finalizeRelease(directory) {
  const { manifestFile, text, names } = requireManifestFiles(directory);
  const digests = {};
  for (const name of names) digests[name] = await manifestDigest(join(directory, name));

  const updated = updateManifest(text, digests);
  const manifestChanged = updated !== text;
  if (manifestChanged) writeFileSync(manifestFile, updated);

  const manifest = readManifest(updated);
  for (const file of manifest.files) {
    const written = await writeBlockMap(join(directory, file.name));
    // The block map builder hashes the file on its own pass; a difference means the file
    // changed while this script was running.
    if (written.sha512 !== digests[file.name].sha512 || written.size !== digests[file.name].size) {
      throw new Error(`${file.name} changed while its block map was being written`);
    }
  }
  await writeChecksums(directory, manifest.version);
  return { ...(await verifyRelease(directory)), manifestChanged };
}

// ---------------------------------------------------------------- command line

async function main(argv) {
  const option = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : fallback;
  };
  const given = option('--release-dir');
  if (argv.includes('--release-dir') && !given) throw new Error('usage: finalize-signed.mjs [--release-dir <directory>] [--check]');
  const directory = given ? resolve(given) : join(root, 'release');
  const checkOnly = argv.includes('--check');
  const report = checkOnly ? await verifyRelease(directory) : await finalizeRelease(directory);
  const action = checkOnly ? 'verified' : report.manifestChanged ? `rewrote ${MANIFEST_NAME} for` : `${MANIFEST_NAME} was already right for`;
  console.log(`finalize-signed: ${action} version ${report.version} in ${directory}`);
  for (const file of report.files) console.log(`  ${file.name}: ${file.size} bytes, sha512 ${file.sha512}, ${file.blocks} blocks`);
  for (const line of report.checksums) console.log(`  ${line}`);
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
const self = fileURLToPath(import.meta.url);
if (process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`finalize-signed: FAILED: ${error.message}`);
    process.exit(1);
  });
}
