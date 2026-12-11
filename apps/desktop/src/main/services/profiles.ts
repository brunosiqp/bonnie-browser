import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../../shared/i18n';
import { spawnApplication } from './system-exec';

export interface BrowserProfile {
  id: string;
  name: string;
}

/** The first profile. Until it is given a name it is shown under one in the language of the interface. */
const DEFAULT: BrowserProfile = { id: 'default', name: '' };
/** The name version 1.0 wrote for the first profile when another one was created; it was never chosen by the person. */
const LEGACY_DEFAULT_NAME = 'Personal';
const named = (profile: BrowserProfile): BrowserProfile =>
  profile.id === DEFAULT.id && (!profile.name || profile.name === LEGACY_DEFAULT_NAME) ? { ...profile, name: t('profiles.defaultName') } : profile;
const VALID_ID = /^[a-z0-9-]{1,40}$/;

let root = '';
let current: BrowserProfile = DEFAULT;

function registryFile(): string {
  return join(root, 'profiles.json');
}

function readRegistry(): BrowserProfile[] {
  try {
    const parsed = JSON.parse(readFileSync(registryFile(), 'utf8')) as BrowserProfile[];
    const extra = parsed.filter((p) => p && typeof p.id === 'string' && VALID_ID.test(p.id) && p.id !== DEFAULT.id && typeof p.name === 'string');
    const first = parsed.find((p) => p?.id === DEFAULT.id && typeof p.name === 'string');
    return [first ?? DEFAULT, ...extra];
  } catch {
    return [DEFAULT];
  }
}

function writeRegistry(profiles: BrowserProfile[]): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(registryFile(), JSON.stringify(profiles, null, 2));
}

function directoryOf(id: string): string {
  return id === DEFAULT.id ? root : join(root, 'Profiles', id);
}

/**
 * Each profile is a separate data directory and runs as its own application instance, so
 * cookies, history, passwords and extensions never mix. Must be called before `ready`.
 */
export function selectProfileFromArgv(argv: string[]): void {
  root = app.getPath('userData');
  // Switches end at a bare double dash; what follows are addresses to open.
  const end = argv.indexOf('--');
  const switches = end === -1 ? argv : argv.slice(0, end);
  const wanted = switches.find((arg) => arg.startsWith('--profile='))?.slice('--profile='.length);
  if (!wanted || wanted === DEFAULT.id || !VALID_ID.test(wanted)) {
    current = readRegistry()[0] ?? DEFAULT;
    return;
  }
  const found = readRegistry().find((p) => p.id === wanted);
  if (!found) return;
  current = found;
  app.setPath('userData', directoryOf(found.id));
}

export function currentProfile(): BrowserProfile {
  return named(current);
}

export function listProfiles(): (BrowserProfile & { current: boolean })[] {
  return readRegistry().map((p) => ({ ...named(p), current: p.id === current.id }));
}

function cleanName(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!trimmed) throw new Error(t('profiles.error.nameRequired'));
  return trimmed;
}

export function createProfile(name: string): BrowserProfile {
  const profiles = readRegistry();
  const clean = cleanName(name);
  if (profiles.some((p) => named(p).name.toLowerCase() === clean.toLowerCase())) throw new Error(t('profiles.error.nameTaken'));
  const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'profile';
  const profile = { id: `${slug}-${randomBytes(3).toString('hex')}`, name: clean };
  writeRegistry([...profiles, profile]);
  return profile;
}

export function renameProfile(id: string, name: string): void {
  const clean = cleanName(name);
  const profiles = readRegistry();
  if (!profiles.some((p) => p.id === id)) throw new Error(t('profiles.error.notFound'));
  writeRegistry(profiles.map((p) => (p.id === id ? { ...p, name: clean } : p)));
  if (current.id === id) current = { id, name: clean };
}

/** Starts (or focuses) the instance that owns a profile. */
export function openProfile(id: string): void {
  if (!readRegistry().some((p) => p.id === id)) throw new Error(t('profiles.error.notFound'));
  const args = app.isPackaged ? [] : [app.getAppPath()];
  // The child keeps the same data root; only the profile differs.
  spawnApplication([...args, `--profile=${id}`], { ...process.env, BONNIE_USER_DATA: root });
}

export function removeProfile(id: string): void {
  if (id === DEFAULT.id) throw new Error(t('profiles.error.firstProfile'));
  if (id === current.id) throw new Error(t('profiles.error.current'));
  if (!VALID_ID.test(id)) throw new Error(t('profiles.error.notFound'));
  const directory = directoryOf(id);
  // A running instance keeps a lock file in its data directory.
  if (existsSync(join(directory, 'lockfile'))) throw new Error(t('profiles.error.running'));
  writeRegistry(readRegistry().filter((p) => p.id !== id));
  rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
