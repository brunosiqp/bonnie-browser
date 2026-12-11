/** Helpers of the update check that need no Electron API. */
import { isLoopbackHttpUrl, parseUrl } from './urls';

/**
 * The update feed an installed build takes from its environment, which is how the update path
 * is tested. It is honoured only when both hold: the app runs on a profile directory given
 * explicitly that lies outside the data directory of the person (the same condition as for the
 * debugging switches), and the feed is served from this machine (`http://127.0.0.1`,
 * `http://localhost`, `http://[::1]`). Otherwise it is ignored and updates keep coming from the
 * releases. The feed returned is the parsed address, never the text as it was given.
 */
export function updateFeedOverride(value: string | undefined, testProfile: boolean): { feed: string | null; ignored: false | 'profile' | 'address' } {
  if (!value) return { feed: null, ignored: false };
  if (!testProfile) return { feed: null, ignored: 'profile' };
  const parsed = isLoopbackHttpUrl(value) ? parseUrl(value) : null;
  if (!parsed) return { feed: null, ignored: 'address' };
  parsed.hash = '';
  return { feed: parsed.href, ignored: false };
}

const RELEASES = 'https://github.com/brunosiqp/bonnie-browser/releases';

function parts(version: string): { numbers: number[]; prerelease: string } | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version.trim());
  if (!match) return null;
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] ?? '' };
}

/** True when `candidate` is a later version than `current`. Unreadable versions are never newer. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parts(candidate);
  const b = parts(current);
  if (!a || !b) return false;
  for (let index = 0; index < 3; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index]! > b.numbers[index]!;
  }
  // 1.2.3 is later than 1.2.3-rc.1; two pre-releases compare as text.
  if (a.prerelease === b.prerelease) return false;
  if (a.prerelease === '') return true;
  if (b.prerelease === '') return false;
  return a.prerelease > b.prerelease;
}

/** The `version:` line of an update manifest (`latest.yml`). */
export function versionFromFeed(manifest: string): string | null {
  const match = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(manifest);
  return match ? match[1]! : null;
}

/** The release page of a version. Only a plain version number is ever put into the address. */
export function releasePageUrl(version: string): string {
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) ? `${RELEASES}/tag/v${version}` : `${RELEASES}/latest`;
}
