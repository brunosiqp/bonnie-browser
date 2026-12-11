import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { agentPartition, guestPartition, partitionKind, privatePartition, userSessionPath } from './session-names';

const here = dirname(fileURLToPath(import.meta.url));
const mainDir = join(here, '..');

describe('the names of browsing sessions', () => {
  test('the session of a user profile is stored inside the folder of that user profile', () => {
    const folder = join('C:', 'data', 'UserProfiles', 'u0123456789ab');
    expect(userSessionPath(folder)).toBe(join(folder, 'Session'));
    expect(userSessionPath(join('C:', 'data', 'UserProfiles', 'ufedcba987654'))).not.toBe(userSessionPath(folder));
  });

  test('private, guest and agent sessions are named by kind and never persist', () => {
    expect(privatePartition('1b4e28ba-2fa1-11d2-883f-0016d3cca427')).toBe('private-1b4e28ba-2fa1-11d2-883f-0016d3cca427');
    expect(guestPartition('1b4e28ba-2fa1-11d2-883f-0016d3cca427')).toBe('guest-1b4e28ba-2fa1-11d2-883f-0016d3cca427');
    expect(agentPartition('sess_Ab-12')).toBe('agent-sess_Ab-12');
    for (const name of [privatePartition(), guestPartition(), agentPartition('abc')]) {
      // Electron keeps a partition on disk only when its name starts with "persist:".
      expect(name.startsWith('persist:')).toBe(false);
      expect(name).not.toContain(':');
    }
    expect(privatePartition()).not.toBe(privatePartition());
    expect(guestPartition()).not.toBe(guestPartition());
  });

  test('no id can turn a name into another kind of session or into a persistent one', () => {
    for (const bad of ['', 'persist:user', 'a:b', '../x', 'a b', 'a/b', 'a\\b', 'x'.repeat(129), 'ç']) {
      expect(() => agentPartition(bad), bad).toThrow();
      expect(() => privatePartition(bad), bad).toThrow();
      expect(() => guestPartition(bad), bad).toThrow();
    }
  });

  test('a name tells its kind', () => {
    expect(partitionKind(privatePartition())).toBe('private');
    expect(partitionKind(guestPartition())).toBe('guest');
    expect(partitionKind(agentPartition('s1'))).toBe('agent');
    for (const other of ['', 'persist:profile-default', 'persist:private-x', 'private-', 'agent-a:b', 'user-u0123456789ab', 'Private-x']) expect(partitionKind(other), other).toBeNull();
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Asking Electron for a session, by partition name or by path. */
const SESSION_REQUEST = /\b(?:fromPartition|fromPath)\s*\(/;
/** A partition name put together by hand: a literal or a template that starts like one. */
const PARTITION_LITERAL = /['"`](?:persist:|private-|guest-|agent-(?=\$\{)|user-(?=\$\{))/;
/** The `partition` web preference, another way to name a session. */
const PARTITION_PREFERENCE = /\bpartition\s*:/;

describe('where sessions are named', () => {
  const key = (file: string): string => relative(mainDir, file).split(sep).join('/');
  const files = sources(mainDir).map((file) => ({ name: key(file), text: readFileSync(file, 'utf8') }));
  const NAMES = 'user-profiles/session-names.ts';
  const SESSIONS = 'user-profiles/sessions.ts';

  test('the scan reads the main process', () => {
    expect(files.length).toBeGreaterThan(40);
    for (const name of [NAMES, SESSIONS, 'context.ts', 'window.ts', 'services/agent-driver.ts']) expect(files.some((file) => file.name === name), name).toBe(true);
  });

  test('only one file asks Electron for a session', () => {
    expect(files.filter((file) => SESSION_REQUEST.test(file.text)).map((file) => file.name)).toEqual([SESSIONS]);
    expect(files.filter((file) => PARTITION_PREFERENCE.test(file.text)).map((file) => file.name)).toEqual([]);
  });

  test('no other file builds a partition name', () => {
    expect(files.filter((file) => file.name !== NAMES && PARTITION_LITERAL.test(file.text)).map((file) => file.name)).toEqual([]);
  });

  test('the file that asks for sessions takes every name from the module of names', () => {
    const text = files.find((file) => file.name === SESSIONS)!.text;
    expect(PARTITION_LITERAL.test(text)).toBe(false);
    const asked = [...text.matchAll(/\b(?:fromPartition|fromPath)\s*\(([^)]*)\)/g)].map((match) => match[1]!.trim());
    expect(asked.length).toBe(3);
    for (const argument of asked) expect(argument).toMatch(/^(?:privatePartition|agentPartition|guestPartition|userSessionPath)\(/);
  });

  test('the patterns catch the ways a session is named by hand', () => {
    for (const text of ['session.fromPartition(name)', "session.fromPath(join(dir, 'Session'))", 'electronSession.fromPartition (x)']) expect(SESSION_REQUEST.test(text), text).toBe(true);
    for (const text of ['`persist:profile-${id}`', "'persist:user'", '`private-${randomUUID()}`', '`agent-${options.sessionId}`', '`guest-${id}`', '`user-${id}`', '"private-x"']) {
      expect(PARTITION_LITERAL.test(text), text).toBe(true);
    }
    for (const text of ["case 'agent-focus':", "join(options.workDir, 'agent-files')", "kind: 'private'", "'user-profiles.json'", 'isPrivate: true']) {
      expect(PARTITION_LITERAL.test(text), text).toBe(false);
    }
    expect(PARTITION_PREFERENCE.test("webPreferences: { partition: 'x' }")).toBe(true);
  });
});
