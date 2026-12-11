import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CrxError, extensionIdFromPublicKey, verifyCrx3, type CrxVerifyOptions } from './crx3';
import { ArchiveError, extractArchive, type ArchiveLimits } from './extension-zip';

export interface UnpackOptions extends CrxVerifyOptions {
  limits?: ArchiveLimits;
}

export interface UnpackedPackage {
  /** The verified extension ID. */
  id: string;
  name: string;
  version: string;
}

/** Removes `//` and block comments outside strings, which extension manifests may carry. */
function stripJsonComments(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end + 1;
    } else if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
    } else if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? text.length : end + 2;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

function parseManifest(text: string): Record<string, unknown> {
  const body = text.replace(/^﻿/, '');
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    try {
      value = JSON.parse(stripJsonComments(body));
    } catch {
      throw new CrxError('manifest', 'The package manifest is not valid JSON.');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new CrxError('manifest', 'The package manifest is not an object.');
  return value as Record<string, unknown>;
}

/** The extension ID a manifest `key` value stands for, or null when the value is unusable. */
export function extensionIdFromManifestKey(key: unknown): string | null {
  if (typeof key !== 'string') return null;
  const body = key.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
  const der = Buffer.from(body, 'base64');
  return der.length > 0 ? extensionIdFromPublicKey(der) : null;
}

/**
 * Verifies a package held in memory and unpacks its archive into `targetDir`,
 * which must not exist yet. Nothing is written before the signatures and the
 * extension ID check out, and what is unpacked is the verified slice of `crx`.
 *
 * A `key` in the manifest must stand for the verified ID. The manifest is then
 * written back with the verified developer key as its `key`, so that the
 * browser derives the verified ID from the unpacked copy rather than one from
 * its path. On any failure `targetDir` is removed and a CrxError is thrown.
 */
export function unpackVerifiedPackage(crx: Buffer, targetDir: string, options: UnpackOptions): UnpackedPackage {
  const verified = verifyCrx3(crx, options);
  // Fails when the directory exists: nothing that was there before is ever mixed in or removed.
  mkdirSync(targetDir);
  try {
    extractArchive(verified.archive, targetDir, options.limits);
    const manifestPath = join(targetDir, 'manifest.json');
    let text: string;
    try {
      text = readFileSync(manifestPath, 'utf8');
    } catch {
      throw new CrxError('manifest', 'The package has no manifest.json at its root.');
    }
    const manifest = parseManifest(text);
    if (Object.hasOwn(manifest, 'key') && extensionIdFromManifestKey(manifest['key']) !== verified.id) {
      throw new CrxError('id-mismatch', 'The key in the package manifest does not belong to the verified extension.');
    }
    // Rewriting the parsed manifest also means the browser reads the same document that was checked here.
    const pinned = { ...manifest, key: verified.publicKey.toString('base64') };
    writeFileSync(manifestPath, JSON.stringify(pinned, null, 2));
    return { id: verified.id, name: String(manifest['name'] ?? ''), version: String(manifest['version'] ?? '') };
  } catch (error) {
    rmSync(targetDir, { recursive: true, force: true });
    if (error instanceof CrxError) throw error;
    if (error instanceof ArchiveError) throw new CrxError('archive', error.message);
    throw new CrxError('archive', `The package could not be unpacked: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** What the extensions page shows for a refused package. Details go to the log. */
export function installErrorMessage(error: CrxError): string {
  switch (error.code) {
    case 'id-mismatch':
      return 'The package does not belong to the requested extension. The extension was not installed.';
    case 'publisher':
      return 'The package is not signed by the Chrome Web Store. The extension was not installed.';
    case 'format':
    case 'signature':
      return 'The package signature is not valid. The extension was not installed.';
    case 'archive':
    case 'manifest':
      return 'The package contents are not valid. The extension was not installed.';
  }
}
