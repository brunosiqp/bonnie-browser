import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rsaKey } from './crx-fixtures';
import { bytesToExtensionAlphabet } from './crx3';
import { VerifiedExtensions, matchesVerifiedRecord } from './extension-records';

const fetchMock = vi.fn(async (_url: string) => new Response('missing', { status: 404 }));
vi.mock('electron', () => ({ net: { fetch: fetchMock } }));

const { ExtensionManager } = await import('./extensions');

const developer = rsaKey();
const id = bytesToExtensionAlphabet(developer.hash.subarray(0, 16));
const SHA = 'a'.repeat(64);

let dir = '';
let logs: string[] = [];

function fakeSession() {
  const loaded: string[] = [];
  return {
    loaded,
    extensions: {
      loadExtension: vi.fn(async (path: string) => {
        loaded.push(path);
        return { id, name: 'Sample', version: '1.2.3', path, manifest: {} };
      }),
      getAllExtensions: () => [],
      getExtension: () => null,
      removeExtension: vi.fn(),
    },
  };
}

/** A store folder as left on disk: its manifest carries a key that stands for the folder name. */
function storeFolder(version = '1.2.3'): string {
  const folder = join(dir, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Sample', version, key: developer.publicKey.toString('base64') }));
  return folder;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bonnie-ext-'));
  logs = [];
  fetchMock.mockClear();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('stored extensions at start-up', () => {
  it('a store folder that no verified install recorded is not loaded, whatever its manifest says', async () => {
    storeFolder();
    const session = fakeSession();
    await new ExtensionManager(dir, session as never, (line) => logs.push(line)).loadAll();
    expect(session.loaded).toEqual([]);
    expect(logs.join('\n')).toMatch(/never verified and is not loaded/);
  });

  it('such a folder is installed again through the verified path when the store can be reached', async () => {
    storeFolder();
    const session = fakeSession();
    await new ExtensionManager(dir, session as never, (line) => logs.push(line)).loadAll({ chromiumVersion: '130.0.0.0' });
    await vi.waitFor(() => expect(logs.join('\n')).toMatch(/could not be replaced by a verified copy/));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`id%3D${id}`);
    expect(session.loaded).toEqual([]);
  });

  it('a folder recorded by a verified install is loaded', async () => {
    const folder = storeFolder();
    new VerifiedExtensions(dir).set(id, { version: '1.2.3', sha256: SHA, installedAt: new Date(0).toISOString() });
    const session = fakeSession();
    await new ExtensionManager(dir, session as never, (line) => logs.push(line)).loadAll();
    expect(session.loaded).toEqual([folder]);
  });

  it('a recorded folder whose contents no longer match the record is not loaded', async () => {
    storeFolder('9.9.9');
    new VerifiedExtensions(dir).set(id, { version: '1.2.3', sha256: SHA, installedAt: new Date(0).toISOString() });
    const session = fakeSession();
    await new ExtensionManager(dir, session as never, (line) => logs.push(line)).loadAll();
    expect(session.loaded).toEqual([]);
  });

  it('a record is not enough without a key that stands for the folder name', async () => {
    const folder = storeFolder();
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Sample', version: '1.2.3' }));
    new VerifiedExtensions(dir).set(id, { version: '1.2.3', sha256: SHA, installedAt: new Date(0).toISOString() });
    const session = fakeSession();
    await new ExtensionManager(dir, session as never, (line) => logs.push(line)).loadAll();
    expect(session.loaded).toEqual([]);
  });

  it('a stored package cannot pass as a pointer to an unpacked extension', async () => {
    const folder = storeFolder();
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'manifest.json'), '{}');
    writeFileSync(join(folder, 'unpacked-path.txt'), elsewhere);
    const session = fakeSession();
    await new ExtensionManager(dir, session as never, (line) => logs.push(line)).loadAll();
    expect(session.loaded).toEqual([]);
  });

  it('removing an extension removes its record', () => {
    storeFolder();
    const records = new VerifiedExtensions(dir);
    records.set(id, { version: '1.2.3', sha256: SHA, installedAt: new Date(0).toISOString() });
    new ExtensionManager(dir, fakeSession() as never, () => undefined).remove(id);
    expect(records.get(id)).toBeNull();
    expect(existsSync(join(dir, id))).toBe(false);
  });
});

describe('the list of verified extensions', () => {
  it('lives outside the extension folders and round-trips', () => {
    const records = new VerifiedExtensions(dir);
    expect(records.all()).toEqual({});
    records.set(id, { version: '1.0', sha256: SHA, installedAt: '2026-01-01T00:00:00.000Z' });
    expect(JSON.parse(readFileSync(join(dir, 'verified.json'), 'utf8'))).toEqual({ [id]: { version: '1.0', sha256: SHA, installedAt: '2026-01-01T00:00:00.000Z' } });
    expect(new VerifiedExtensions(dir).get(id)?.version).toBe('1.0');
    records.remove(id);
    expect(records.get(id)).toBeNull();
  });

  it('an unreadable or malformed list verifies nothing', () => {
    const records = new VerifiedExtensions(dir);
    for (const text of ['not json', '[]', 'null', JSON.stringify({ [id]: { version: '1.0' } }), JSON.stringify({ [id]: { version: '1.0', sha256: 'short', installedAt: 'x' } }), JSON.stringify({ 'not-an-id': { version: '1', sha256: SHA, installedAt: 'x' } })]) {
      writeFileSync(join(dir, 'verified.json'), text);
      expect(records.all(), text).toEqual({});
    }
    expect(() => records.set('not-an-id', { version: '1', sha256: SHA, installedAt: 'x' })).toThrow();
  });

  it('matches a manifest by its version', () => {
    const record = { version: '1.2.3', sha256: SHA, installedAt: 'x' };
    expect(matchesVerifiedRecord(record, { version: '1.2.3' })).toBe(true);
    expect(matchesVerifiedRecord(record, { version: '1.2.4' })).toBe(false);
    expect(matchesVerifiedRecord(record, {})).toBe(false);
    expect(matchesVerifiedRecord(null, { version: '1.2.3' })).toBe(false);
  });
});
