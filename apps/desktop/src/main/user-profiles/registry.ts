import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UserProfileSummary } from '../../shared/types';
import { backupOf, readJsonWithBackup, writeJsonAtomic } from './atomic-file';
import { isUserProfileId, newUserProfileId, registryFile, userProfilesRoot } from './layout';

/** One user profile as the registry keeps it. Its data lives in the folder named after `id`. */
export interface UserProfile {
  /** "u" and twelve hexadecimal digits; never derived from the username. */
  id: string;
  /** Unique on this computer, compared without regard to case. */
  username: string;
  displayName: string;
  /** Accent colour, `#rrggbb`. */
  color: string;
  /** What stands for the user profile where no photo is set; null until one is chosen. */
  avatar: string | null;
  /** ISO 8601. */
  createdAt: string;
  /** True while the name was given by the app and not yet confirmed by the person. */
  needsReview: boolean;
}

export interface UserProfileRegistryData {
  version: 1;
  profiles: UserProfile[];
  /** Id of the user profile whose window was used last. */
  lastUsed: string | null;
  /** Whether to ask which user profile to open when the app starts. */
  pickerOnStart: boolean;
}

export type UserProfileErrorCode = 'usernameRequired' | 'usernameInvalid' | 'usernameTaken' | 'displayNameRequired' | 'notFound';

/** A refusal of the registry. The code is what callers translate; the message is for logs. */
export class UserProfileError extends Error {
  constructor(readonly code: UserProfileErrorCode) {
    super(`user profile: ${code}`);
    this.name = 'UserProfileError';
  }
}

export const USERNAME_MAX = 32;
export const DISPLAY_NAME_MAX = 40;
/** Letters and digits of any script, dot, hyphen and underscore. */
const USERNAME = /^[\p{L}\p{N}._-]+$/u;
const COLOR = /^#[0-9a-f]{6}$/i;
export const USER_PROFILE_COLORS = ['#0a84ff', '#7a4ff0', '#ff7a59', '#e5484d', '#d9822b', '#46a758', '#12a594', '#8e8e93'] as const;

/** The form in which two usernames are the same username. */
export function usernameKey(username: string): string {
  return username.normalize('NFC').toLowerCase();
}

/** The username as stored, or a refusal. */
export function validateUsername(value: unknown): string {
  if (typeof value !== 'string') throw new UserProfileError('usernameRequired');
  const username = value.trim().normalize('NFC');
  if (!username) throw new UserProfileError('usernameRequired');
  if ([...username].length > USERNAME_MAX || !USERNAME.test(username)) throw new UserProfileError('usernameInvalid');
  return username;
}

/** The display name as stored, or a refusal. */
export function validateDisplayName(value: unknown): string {
  if (typeof value !== 'string') throw new UserProfileError('displayNameRequired');
  const name = [...value.trim().replace(/\s+/g, ' ')].slice(0, DISPLAY_NAME_MAX).join('').trim();
  if (!name) throw new UserProfileError('displayNameRequired');
  return name;
}

/** A free username made from a display name, for a user profile created without one. */
export function suggestUsername(displayName: string, taken: (username: string) => boolean): string {
  const base =
    [...displayName.normalize('NFC').toLowerCase().replace(/\s+/g, '.')]
      .filter((char) => USERNAME.test(char))
      .slice(0, USERNAME_MAX - 4)
      .join('')
      .replace(/^[._-]+|[._-]+$/g, '') || 'user';
  if (!taken(base)) return base;
  for (let n = 2; ; n++) if (!taken(`${base}${n}`)) return `${base}${n}`;
}

function parseEntry(value: unknown): UserProfile | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (!isUserProfileId(entry['id'])) return null;
  try {
    return {
      id: entry['id'],
      username: validateUsername(entry['username']),
      displayName: validateDisplayName(entry['displayName']),
      color: typeof entry['color'] === 'string' && COLOR.test(entry['color']) ? entry['color'].toLowerCase() : USER_PROFILE_COLORS[0],
      avatar: typeof entry['avatar'] === 'string' && entry['avatar'].length <= 64 ? entry['avatar'] : null,
      createdAt: typeof entry['createdAt'] === 'string' && !Number.isNaN(Date.parse(entry['createdAt'])) ? entry['createdAt'] : new Date(0).toISOString(),
      needsReview: entry['needsReview'] === true,
    };
  } catch {
    return null;
  }
}

/** The content of a registry file, or null when it is not one. Entries that do not hold are left out. */
export function parseRegistry(value: unknown): UserProfileRegistryData | null {
  if (typeof value !== 'object' || value === null) return null;
  const data = value as Record<string, unknown>;
  if (data['version'] !== 1 || !Array.isArray(data['profiles'])) return null;
  const profiles: UserProfile[] = [];
  const ids = new Set<string>();
  const usernames = new Set<string>();
  for (const raw of data['profiles']) {
    const entry = parseEntry(raw);
    if (!entry || ids.has(entry.id) || usernames.has(usernameKey(entry.username))) continue;
    ids.add(entry.id);
    usernames.add(usernameKey(entry.username));
    profiles.push(entry);
  }
  // A file that listed user profiles and yields none is damaged, not empty.
  if (data['profiles'].length > 0 && profiles.length === 0) return null;
  const lastUsed = typeof data['lastUsed'] === 'string' && ids.has(data['lastUsed']) ? data['lastUsed'] : null;
  return { version: 1, profiles, lastUsed, pickerOnStart: data['pickerOnStart'] === true };
}

export interface UserProfileRegistryLoad {
  registry: UserProfileRegistry;
  /** False when no registry was ever written in this data directory. */
  existed: boolean;
}

/**
 * The list of user profiles of this computer, kept in `user-profiles.json`. Every change is
 * written at once, atomically, with the previous content kept as a backup.
 */
export class UserProfileRegistry {
  private constructor(
    private readonly file: string,
    private data: UserProfileRegistryData,
  ) {}

  /**
   * Reads the registry, from its backup when the file itself does not hold. When both are
   * unreadable the files are set aside and the list is rebuilt from the folders on disk, so
   * no user profile is lost with the registry.
   */
  static load(userData: string, log: (message: string) => void = () => {}): UserProfileRegistryLoad {
    const file = registryFile(userData);
    const read = readJsonWithBackup(file, parseRegistry);
    if (read.value) {
      const registry = new UserProfileRegistry(file, read.value);
      if (read.source === 'backup') {
        log('user profiles: the registry was unreadable and was restored from its backup');
        // The backup is the good copy: it must not be replaced by the damaged file.
        registry.write(false);
      }
      return { registry, existed: true };
    }
    const registry = new UserProfileRegistry(file, { version: 1, profiles: [], lastUsed: null, pickerOnStart: false });
    if (!read.exists) return { registry, existed: false };
    const stamp = Date.now();
    for (const path of [file, backupOf(file)]) {
      try {
        if (existsSync(path)) renameSync(path, `${path}.unreadable-${stamp}`);
      } catch (error) {
        log(`user profiles: could not set aside ${path}: ${String(error)}`);
      }
    }
    const found = existingFolders(userData);
    for (const id of found) {
      registry.data.profiles.push({
        id,
        username: suggestUsername('user', (name) => registry.findByUsername(name) !== null),
        displayName: id,
        color: USER_PROFILE_COLORS[registry.data.profiles.length % USER_PROFILE_COLORS.length]!,
        avatar: null,
        createdAt: new Date().toISOString(),
        needsReview: true,
      });
    }
    log(`user profiles: the registry and its backup were unreadable; ${found.length} user profile(s) were listed again from their folders`);
    if (found.length > 0) registry.write(false);
    return { registry, existed: true };
  }

  list(): UserProfile[] {
    return this.data.profiles.map((entry) => ({ ...entry }));
  }

  get(id: string): UserProfile | null {
    const entry = this.data.profiles.find((p) => p.id === id);
    return entry ? { ...entry } : null;
  }

  findByUsername(username: string): UserProfile | null {
    const key = usernameKey(username.trim());
    const entry = this.data.profiles.find((p) => usernameKey(p.username) === key);
    return entry ? { ...entry } : null;
  }

  get lastUsed(): string | null {
    return this.data.lastUsed;
  }

  get pickerOnStart(): boolean {
    return this.data.pickerOnStart;
  }

  /** Adds a user profile. Without a username one is made from the display name. */
  create(input: { displayName: unknown; username?: unknown; color?: string; needsReview?: boolean }): UserProfile {
    const displayName = validateDisplayName(input.displayName);
    const taken = (name: string): boolean => this.findByUsername(name) !== null;
    const username = input.username === undefined || input.username === '' ? suggestUsername(displayName, taken) : validateUsername(input.username);
    if (taken(username)) throw new UserProfileError('usernameTaken');
    const entry: UserProfile = {
      id: newUserProfileId((id) => this.data.profiles.some((p) => p.id === id)),
      username,
      displayName,
      color: input.color && COLOR.test(input.color) ? input.color.toLowerCase() : USER_PROFILE_COLORS[this.data.profiles.length % USER_PROFILE_COLORS.length]!,
      avatar: null,
      createdAt: new Date().toISOString(),
      needsReview: input.needsReview ?? false,
    };
    this.data = { ...this.data, profiles: [...this.data.profiles, entry], lastUsed: this.data.lastUsed ?? entry.id };
    this.write();
    return { ...entry };
  }

  /** Changes the names or the colour of a user profile. Its id and its folder stay. */
  update(id: string, patch: { displayName?: unknown; username?: unknown; color?: unknown; needsReview?: boolean }): UserProfile {
    const current = this.data.profiles.find((p) => p.id === id);
    if (!current) throw new UserProfileError('notFound');
    const next = { ...current };
    if (patch.displayName !== undefined) next.displayName = validateDisplayName(patch.displayName);
    if (patch.username !== undefined) {
      next.username = validateUsername(patch.username);
      const other = this.findByUsername(next.username);
      if (other && other.id !== id) throw new UserProfileError('usernameTaken');
    }
    if (typeof patch.color === 'string' && COLOR.test(patch.color)) next.color = patch.color.toLowerCase();
    if (patch.needsReview !== undefined) next.needsReview = patch.needsReview;
    this.data = { ...this.data, profiles: this.data.profiles.map((p) => (p.id === id ? next : p)) };
    this.write();
    return { ...next };
  }

  setLastUsed(id: string): void {
    if (this.data.lastUsed === id || !this.data.profiles.some((p) => p.id === id)) return;
    this.data = { ...this.data, lastUsed: id };
    this.write();
  }

  setPickerOnStart(value: boolean): void {
    if (this.data.pickerOnStart === value) return;
    this.data = { ...this.data, pickerOnStart: value };
    this.write();
  }

  private write(backup = true): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, this.data, { backup });
  }
}

function existingFolders(userData: string): string[] {
  try {
    return readdirSync(userProfilesRoot(userData), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isUserProfileId(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** What the interface shows of a user profile. */
export function summaryOf(entry: UserProfile): UserProfileSummary {
  return { id: entry.id, username: entry.username, displayName: entry.displayName, color: entry.color, avatar: entry.avatar, needsReview: entry.needsReview };
}
