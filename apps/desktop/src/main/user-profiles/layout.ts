import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

/**
 * Where user profiles live below the data directory of the app:
 *
 *   <userData>/
 *     user-profiles.json (+ .bak)   the registry
 *     app-settings.json             settings of the app as a whole
 *     UserProfiles/<id>/            everything one user profile owns
 *       browser.db, vault.json, vault.key(.bak), prefs.json, ui-settings.json,
 *       avatar.png, session.json, extensions/, Session/
 *
 * The folder of a user profile is named after its id, never after its username, so a rename
 * moves nothing on disk.
 */
export const REGISTRY_FILE = 'user-profiles.json';
export const APP_SETTINGS_FILE = 'app-settings.json';
export const USER_PROFILES_DIR = 'UserProfiles';

/** "u" followed by twelve lowercase hexadecimal digits. */
export const USER_PROFILE_ID = /^u[0-9a-f]{12}$/;

export function isUserProfileId(value: unknown): value is string {
  return typeof value === 'string' && USER_PROFILE_ID.test(value);
}

/** A new id, random and unrelated to any name. `taken` is asked until it says no. */
export function newUserProfileId(taken: (id: string) => boolean = () => false, random: (bytes: number) => Buffer = randomBytes): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = `u${random(6).toString('hex')}`;
    if (!taken(id)) return id;
  }
  throw new Error('No free user profile id was found');
}

export function registryFile(userData: string): string {
  return join(userData, REGISTRY_FILE);
}

export function appSettingsFile(userData: string): string {
  return join(userData, APP_SETTINGS_FILE);
}

export function userProfilesRoot(userData: string): string {
  return join(userData, USER_PROFILES_DIR);
}

/** The folder of one user profile. Refuses anything that is not an id, so no caller can leave the root. */
export function userProfileDir(userData: string, id: string): string {
  if (!isUserProfileId(id)) throw new Error('Invalid user profile id');
  return join(userProfilesRoot(userData), id);
}

export interface UserProfileFiles {
  database: string;
  vault: string;
  vaultKey: string;
  prefs: string;
  uiSettings: string;
  avatar: string;
  savedSession: string;
  extensions: string;
  /** Storage of the Electron session: cookies, site storage, caches, service workers. */
  sessionStorage: string;
}

export function userProfileFiles(dir: string): UserProfileFiles {
  return {
    database: join(dir, 'browser.db'),
    vault: join(dir, 'vault.json'),
    vaultKey: join(dir, 'vault.key'),
    prefs: join(dir, 'prefs.json'),
    uiSettings: join(dir, 'ui-settings.json'),
    avatar: join(dir, 'avatar.png'),
    savedSession: join(dir, 'session.json'),
    extensions: join(dir, 'extensions'),
    sessionStorage: join(dir, 'Session'),
  };
}
