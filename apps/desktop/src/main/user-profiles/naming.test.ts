import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

/**
 * Two different things are called "profile" around this app: the user profiles of the person
 * (their own browsing data) and the "profiles" of the agent platform (saved states of agent
 * sessions). In the code of the desktop app an identifier therefore never says just
 * `Profile`: it says whose. This test reads every identifier of `apps/desktop/src` and fails
 * on one that does not.
 */
const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', '..');

/** The words that say which kind of profile an identifier is about, right before the word itself. */
const QUALIFIED = /(?:[Uu]ser|[Cc]hromium|[Ll]egacy|[Aa]gent)Profiles?/g;

/**
 * Identifiers that keep a bare `Profile`, each with the reason. An entry that is no longer
 * found fails the test, so the list cannot outlive its reasons. The names are written as
 * strings so that this list is not itself a use of them.
 */
const ALLOWED = new Map<string, string>([
  ['onTestProfile', 'Names the data directory of a test run, as the tools and the tests around the app do ("throwaway profile").'],
  ['testProfile', 'The same notion as onTestProfile, as a parameter of the updater and of the language override.'],
  ['ProfileLocation', 'Describes where the data directory of the run lies; it predates user profiles and is about the directory.'],
]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Every identifier of a source text: names of declarations, references, properties and JSX tags. */
function identifiers(fileName: string, text: string): string[] {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** True for an identifier that says `Profile` without saying whose. */
function isBare(identifier: string): boolean {
  return /Profile/.test(identifier.replace(QUALIFIED, ''));
}

describe('the word "Profile" in identifiers', () => {
  const key = (file: string): string => relative(srcDir, file).split(sep).join('/');
  const files = sources(srcDir).map((file) => ({ name: key(file), names: identifiers(file, readFileSync(file, 'utf8')) }));

  test('the scan reads the whole source tree of the desktop app', () => {
    expect(files.length).toBeGreaterThan(150);
    for (const name of ['main/context.ts', 'main/user-profiles/registry.ts', 'renderer/src/pages/Settings.tsx', 'preload/page.ts', 'shared/types.ts']) {
      expect(files.some((file) => file.name === name), name).toBe(true);
    }
    expect(files.find((file) => file.name === 'main/user-profiles/registry.ts')!.names).toContain('UserProfileRegistry');
  });

  test('never stands alone', () => {
    const offenders = files.flatMap((file) => [...new Set(file.names)].filter((name) => isBare(name) && !ALLOWED.has(name)).map((name) => `${file.name}: ${name}`));
    expect(offenders).toEqual([]);
  });

  test('every exception is still in use and says why', () => {
    const used = new Set(files.flatMap((file) => file.names));
    expect([...ALLOWED.keys()].filter((name) => !used.has(name))).toEqual([]);
    for (const [name, reason] of ALLOWED) {
      expect(isBare(name), name).toBe(true);
      expect(reason.length, name).toBeGreaterThan(40);
    }
  });

  test('the rule tells a qualified name from a bare one', () => {
    for (const bare of ['Profile', 'Profiles', 'ProfileData', 'BrowserProfile', 'currentProfile', 'listProfiles', 'selectProfileFromArgv', 'ProfilesCard', 'UserProfileOrProfile', 'userProfile_Profile']) {
      expect(isBare(bare), bare).toBe(true);
    }
    for (const qualified of ['UserProfile', 'UserProfiles', 'UserProfileRegistry', 'UserProfileRuntime', 'defaultUserProfileId', 'locateChromiumProfiles', 'ChromiumProfile', 'LegacyProfileEntry', 'AgentProfile', 'userProfiles', 'userProfileDir', 'profileId', 'profile', 'profiles']) {
      expect(isBare(qualified), qualified).toBe(false);
    }
    // Strings, comments and the text of the interface are not identifiers.
    expect(identifiers('x.tsx', "const a = 'Add Profile'; /* Profile */ const b = <p>Profile</p>; const c = `Profile ${a}`;")).toEqual(['a', 'b', 'p', 'p', 'c', 'a']);
    expect(identifiers('x.ts', 'class ProfileData { #secretProfile = 1; openProfile(): void {} }')).toEqual(['ProfileData', '#secretProfile', 'openProfile']);
  });
});
