import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Read-only view of the "profiles" of version 1.0.x, kept for the migration of that data.
 * Nothing here writes, starts a process or changes the data directory of the app.
 *
 * Version 1.0.x ran one application instance per profile. The first one, `default`, used the
 * data directory itself (with its store under `profiles/default`); every other one used
 * `Profiles/<id>` as a complete data directory of its own. `profiles.json` listed them.
 */
export interface LegacyProfileEntry {
  id: string;
  /** Empty when the first one was never given a name. */
  name: string;
}

export const LEGACY_DEFAULT_ID = 'default';
const VALID_ID = /^[a-z0-9-]{1,40}$/;

/** The entries of `profiles.json`, the first one always present. */
export function readLegacyRegistry(root: string): LegacyProfileEntry[] {
  const first: LegacyProfileEntry = { id: LEGACY_DEFAULT_ID, name: '' };
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'profiles.json'), 'utf8')) as LegacyProfileEntry[];
    const extra = parsed.filter((p) => p && typeof p.id === 'string' && VALID_ID.test(p.id) && p.id !== LEGACY_DEFAULT_ID && typeof p.name === 'string');
    const named = parsed.find((p) => p?.id === LEGACY_DEFAULT_ID && typeof p.name === 'string');
    return [named ?? first, ...extra];
  } catch {
    return [first];
  }
}

/** The data directory an instance of version 1.0.x used for one of its entries. */
export function legacyDataDirectory(root: string, id: string): string {
  if (id === LEGACY_DEFAULT_ID) return root;
  if (!VALID_ID.test(id)) throw new Error('Invalid legacy id');
  return join(root, 'Profiles', id);
}
