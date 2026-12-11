import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Data written by version 1.0.x, which kept a single set of personal data in the data
 * directory itself and started one application instance per extra "profile".
 *
 * PLACEHOLDER. The migration of that data into a user profile is not written yet. Until it
 * is, `migrateLegacyData` touches nothing and answers "pending": the app starts with a fresh
 * user profile and every file of version 1.0.x stays exactly where it is, unread and
 * unchanged, for the migration to pick up.
 */

/** Where version 1.0.x kept the personal data, relative to the data directory. */
const LEGACY_MARKERS = [
  join('profiles', 'default', 'browser.db'),
  join('profiles', 'default', 'vault.json'),
  join('Partitions', 'profile-default'),
  'profiles.json',
] as const;

export type LegacyMigrationStatus =
  /** Version 1.0.x data is present and was not migrated; it is untouched. */
  | 'pending'
  /** The data was moved into user profiles and the registry was written. */
  | 'done';

export interface LegacyMigrationResult {
  status: LegacyMigrationStatus;
  /** One line for the log. Names no site, account or file content. */
  detail: string;
}

/** True when the data directory holds personal data in the layout of version 1.0.x. */
export function hasLegacyData(userData: string): boolean {
  return LEGACY_MARKERS.some((marker) => existsSync(join(userData, marker)));
}

/**
 * Called once at start, before any store or session opens, when no registry of user profiles
 * exists and `hasLegacyData` is true.
 *
 * PLACEHOLDER: migrates nothing and leaves every old file in place.
 */
export async function migrateLegacyData(userData: string): Promise<LegacyMigrationResult> {
  void userData;
  return { status: 'pending', detail: 'data of version 1.0 was found and left untouched; its migration is not available in this build' };
}
