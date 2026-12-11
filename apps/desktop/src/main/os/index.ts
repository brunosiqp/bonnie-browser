import { defaultBrowser as linuxDefaultBrowser } from './default-browser/linux';
import type { DefaultBrowser } from './default-browser/types';
import { defaultBrowser as unsupportedDefaultBrowser } from './default-browser/unsupported';
import { defaultBrowser as win32DefaultBrowser } from './default-browser/win32';
import { downloads as linuxDownloads } from './downloads/linux';
import type { OsDownloads } from './downloads/types';
import { downloads as unsupportedDownloads } from './downloads/unsupported';
import { downloads as win32Downloads } from './downloads/win32';
import { keyProtection as linuxKeyProtection } from './key-protection/linux';
import type { KeyProtection } from './key-protection/types';
import { keyProtection as unsupportedKeyProtection } from './key-protection/unsupported';
import { keyProtection as win32KeyProtection } from './key-protection/win32';
import { paths as linuxPaths } from './paths/linux';
import type { OsPaths } from './paths/types';
import { paths as unsupportedPaths } from './paths/unsupported';
import { paths as win32Paths } from './paths/win32';
import { shortcutModifier as linuxShortcutModifier } from './shortcuts-mod/linux';
import type { ShortcutModifier } from './shortcuts-mod/types';
import { shortcutModifier as unsupportedShortcutModifier } from './shortcuts-mod/unsupported';
import { shortcutModifier as win32ShortcutModifier } from './shortcuts-mod/win32';
import type { UserVerification } from './user-verification/types';
import { userVerification as unsupportedUserVerification } from './user-verification/unsupported';

/**
 * Everything the main process does differently from one operating system to another sits
 * behind this layer. It is the only place that reads the platform; the rest of the main
 * process asks the layer, and tests ask for the layer of the platform they want.
 */

export type OsName = 'win32' | 'linux' | 'unsupported';

export interface OsLayer {
  readonly name: OsName;
  readonly paths: OsPaths;
  readonly keyProtection: KeyProtection;
  readonly defaultBrowser: DefaultBrowser;
  readonly shortcutModifier: ShortcutModifier;
  readonly downloads: OsDownloads;
  readonly userVerification: UserVerification;
  /** Whether windows can be drawn over a translucent material of the system. */
  readonly translucentWindows: boolean;
}

const win32: OsLayer = {
  name: 'win32',
  paths: win32Paths,
  keyProtection: win32KeyProtection,
  defaultBrowser: win32DefaultBrowser,
  shortcutModifier: win32ShortcutModifier,
  downloads: win32Downloads,
  userVerification: unsupportedUserVerification,
  translucentWindows: true,
};

const linux: OsLayer = {
  name: 'linux',
  paths: linuxPaths,
  keyProtection: linuxKeyProtection,
  defaultBrowser: linuxDefaultBrowser,
  shortcutModifier: linuxShortcutModifier,
  downloads: linuxDownloads,
  userVerification: unsupportedUserVerification,
  translucentWindows: false,
};

const unsupported: OsLayer = {
  name: 'unsupported',
  paths: unsupportedPaths,
  keyProtection: unsupportedKeyProtection,
  defaultBrowser: unsupportedDefaultBrowser,
  shortcutModifier: unsupportedShortcutModifier,
  downloads: unsupportedDownloads,
  userVerification: unsupportedUserVerification,
  translucentWindows: false,
};

/** The layer of a platform. Systems without one get the layer that refuses or reports instead of guessing. */
export function osFor(platform: NodeJS.Platform): OsLayer {
  if (platform === 'win32') return win32;
  if (platform === 'linux') return linux;
  return unsupported;
}

/** The platform this process runs on, for functions that take the platform as a parameter. */
export const hostPlatform: NodeJS.Platform = process.platform;

/** The layer of the system this process runs on. */
export const hostOs: OsLayer = osFor(hostPlatform);
