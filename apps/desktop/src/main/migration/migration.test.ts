import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { LEGACY_DEFAULT_ID, legacyDataDirectory, readLegacyRegistry } from '../services/profiles';
import { hasLegacyData, migrateLegacyData } from './index';

const scratch = mkdtempSync(join(tmpdir(), 'bonnie-migration-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A data directory shaped like the one version 1.0.x leaves behind. All content is made up. */
function legacyDataDir(name: string): string {
  const root = join(scratch, name);
  const files: Record<string, string> = {
    'profiles/default/browser.db': 'made-up database bytes',
    'profiles/default/vault.json': '{"made":"up"}',
    'profiles/default/vault.key': 'plain:bWFkZS11cA==',
    'Partitions/profile-default/Network/Cookies': 'made-up cookies',
    'Profiles/work-1a2b3c/profiles/default/browser.db': 'made-up database of a second instance',
    'profiles.json': JSON.stringify([
      { id: 'default', name: 'Personal' },
      { id: 'work-1a2b3c', name: 'Work' },
      { id: '../escape', name: 'Bad' },
    ]),
    'ui-settings.json': '{"theme":"dark"}',
    'prefs.json': '{"blocking":false}',
    'session.json': '{"windows":[]}',
  };
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

/** Every file below a directory with its content hash and times, to see that nothing changed. */
function fingerprint(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[full.slice(root.length)] = `${createHash('sha256').update(readFileSync(full)).digest('hex')} ${statSync(full).mtimeMs}`;
    }
  };
  walk(root);
  return out;
}

describe('data of version 1.0.x', () => {
  test('is recognised by where it kept the personal data', () => {
    expect(hasLegacyData(legacyDataDir('full'))).toBe(true);
    const empty = join(scratch, 'empty');
    mkdirSync(empty, { recursive: true });
    expect(hasLegacyData(empty)).toBe(false);
    // A data directory in the new layout only.
    const fresh = join(scratch, 'fresh');
    mkdirSync(join(fresh, 'UserProfiles', 'u0123456789ab'), { recursive: true });
    writeFileSync(join(fresh, 'user-profiles.json'), '{}');
    writeFileSync(join(fresh, 'app-settings.json'), '{}');
    writeFileSync(join(fresh, 'filters.bin'), '');
    expect(hasLegacyData(fresh)).toBe(false);
    for (const marker of ['profiles/default/browser.db', 'profiles/default/vault.json', 'profiles.json']) {
      const only = join(scratch, `only-${marker.replace(/\W/g, '-')}`);
      mkdirSync(join(only, marker, '..'), { recursive: true });
      writeFileSync(join(only, marker), 'x');
      expect(hasLegacyData(only), marker).toBe(true);
    }
  });

  test('the placeholder migration reports "pending" and leaves every file untouched', async () => {
    const root = legacyDataDir('untouched');
    const before = fingerprint(root);
    const result = await migrateLegacyData(root);
    expect(result.status).toBe('pending');
    expect(result.detail).toMatch(/left untouched/);
    expect(fingerprint(root)).toEqual(before);
    // Nothing of the new layout was created either. Names are compared without case: on a
    // file system that ignores it, `profiles` and `Profiles` are one folder, as they were for 1.0.x.
    expect([...new Set(readdirSync(root).map((name) => name.toLowerCase()))].sort()).toEqual(['partitions', 'prefs.json', 'profiles', 'profiles.json', 'session.json', 'ui-settings.json']);
  });

  test('the old registry is read without being changed, and only real entries get a directory', () => {
    const root = legacyDataDir('reader');
    const before = fingerprint(root);
    expect(readLegacyRegistry(root)).toEqual([
      { id: 'default', name: 'Personal' },
      { id: 'work-1a2b3c', name: 'Work' },
    ]);
    expect(legacyDataDirectory(root, LEGACY_DEFAULT_ID)).toBe(root);
    expect(legacyDataDirectory(root, 'work-1a2b3c')).toBe(join(root, 'Profiles', 'work-1a2b3c'));
    for (const bad of ['../escape', 'a/b', '', 'UPPER']) expect(() => legacyDataDirectory(root, bad), bad).toThrow();
    expect(readLegacyRegistry(join(scratch, 'nothing-here'))).toEqual([{ id: 'default', name: '' }]);
    expect(fingerprint(root)).toEqual(before);
  });
});
