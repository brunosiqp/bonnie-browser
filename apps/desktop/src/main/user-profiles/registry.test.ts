import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { backupOf, readJsonWithBackup, writeFileAtomic, writeJsonAtomic } from './atomic-file';
import { USER_PROFILE_ID, isUserProfileId, newUserProfileId, registryFile, userProfileDir, userProfileFiles, userProfilesRoot } from './layout';
import { UserProfileError, UserProfileRegistry, parseRegistry, suggestUsername, usernameKey, validateDisplayName, validateUsername, type UserProfileErrorCode } from './registry';

const scratch = mkdtempSync(join(tmpdir(), 'bonnie-user-profiles-test-'));
let userData = '';
let run = 0;

beforeEach(() => {
  userData = join(scratch, `data-${++run}`);
  mkdirSync(userData, { recursive: true });
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function refusal(action: () => unknown): UserProfileErrorCode | 'no refusal' {
  try {
    action();
  } catch (error) {
    if (error instanceof UserProfileError) return error.code;
    throw error;
  }
  return 'no refusal';
}

const onDisk = (): { version: number; profiles: { id: string; username: string; displayName: string }[]; lastUsed: string | null; pickerOnStart: boolean } =>
  JSON.parse(readFileSync(registryFile(userData), 'utf8'));

describe('the layout of user profiles', () => {
  test('an id is "u" and twelve hexadecimal digits, and says nothing about a name', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newUserProfileId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^u[0-9a-f]{12}$/);
    expect(USER_PROFILE_ID.test('u0123456789ab')).toBe(true);
    for (const bad of ['', 'u0123456789a', 'u0123456789abc', 'U0123456789ab', 'u0123456789aG', 'x0123456789ab', 'default', '../u0123456789ab', 'u0123456789ab/..', 7, null, undefined]) {
      expect(isUserProfileId(bad), String(bad)).toBe(false);
    }
  });

  test('an id that is taken is drawn again', () => {
    const bytes = [Buffer.from('000000000001', 'hex'), Buffer.from('000000000002', 'hex')];
    const drawn = newUserProfileId((id) => id === 'u000000000001', () => bytes.shift()!);
    expect(drawn).toBe('u000000000002');
    expect(() => newUserProfileId(() => true)).toThrow();
  });

  test('the folder of a user profile is named after its id and nothing else gets a folder', () => {
    expect(userProfileDir(userData, 'u0123456789ab')).toBe(join(userData, 'UserProfiles', 'u0123456789ab'));
    for (const bad of ['..', '../other', 'u0123456789ab/../..', 'personal', '']) expect(() => userProfileDir(userData, bad), bad).toThrow();
    const files = userProfileFiles(userProfileDir(userData, 'u0123456789ab'));
    const root = join(userData, 'UserProfiles', 'u0123456789ab');
    expect(files).toEqual({
      database: join(root, 'browser.db'),
      vault: join(root, 'vault.json'),
      vaultKey: join(root, 'vault.key'),
      prefs: join(root, 'prefs.json'),
      uiSettings: join(root, 'ui-settings.json'),
      avatar: join(root, 'avatar.png'),
      savedSession: join(root, 'session.json'),
      extensions: join(root, 'extensions'),
      sessionStorage: join(root, 'Session'),
    });
  });
});

describe('usernames and display names', () => {
  test('a username is made of letters, digits, dot, hyphen and underscore', () => {
    for (const good of ['bruno', 'Bruno.S', 'a', 'user_01', 'work-2', 'joão', 'Ana.Luíza_7', '日本語', 'x'.repeat(32)]) expect(validateUsername(good), good).toBe(good.normalize('NFC'));
    expect(validateUsername('  spaced  ')).toBe('spaced');
    for (const bad of ['two words', 'a/b', 'a\\b', 'a:b', 'a@b', '..\\x', 'x'.repeat(33), 'tab\tname', 'semi;colon', 'quote"', 'emoji😀', 'a b']) {
      expect(refusal(() => validateUsername(bad)), bad).toBe('usernameInvalid');
    }
    for (const missing of ['', '   ', undefined, null, 7, {}]) expect(refusal(() => validateUsername(missing)), String(missing)).toBe('usernameRequired');
  });

  test('two usernames that differ only by case are the same username', () => {
    expect(usernameKey('Bruno')).toBe(usernameKey('bRUNO'));
    expect(usernameKey('JOÃO')).toBe(usernameKey('joão'));
    // The same letter written composed and decomposed.
    expect(usernameKey('joão')).toBe(usernameKey('joão'));
    expect(usernameKey('bruno')).not.toBe(usernameKey('bruno2'));
  });

  test('a display name is required, trimmed and bounded', () => {
    expect(validateDisplayName('  Bruno   Siqueira ')).toBe('Bruno Siqueira');
    expect(validateDisplayName('x'.repeat(80))).toHaveLength(40);
    for (const missing of ['', '   ', '\n\t', undefined, null, 3]) expect(refusal(() => validateDisplayName(missing)), String(missing)).toBe('displayNameRequired');
  });

  test('a username suggested from a display name is valid and free', () => {
    expect(suggestUsername('Personal', () => false)).toBe('personal');
    expect(suggestUsername('Bruno Siqueira', () => false)).toBe('bruno.siqueira');
    expect(suggestUsername('Trabalho / Cliente!', () => false)).toBe('trabalho..cliente');
    expect(suggestUsername('!!!', () => false)).toBe('user');
    const taken = new Set(['work', 'work2']);
    expect(suggestUsername('Work', (name) => taken.has(name))).toBe('work3');
    for (const name of ['Personal', 'Ça va?', '  .hidden.  ', 'x'.repeat(90)]) expect(() => validateUsername(suggestUsername(name, () => false))).not.toThrow();
  });
});

describe('the registry of user profiles', () => {
  test('a data directory without a registry says so and writes nothing', () => {
    const { registry, existed } = UserProfileRegistry.load(userData);
    expect(existed).toBe(false);
    expect(registry.list()).toEqual([]);
    expect(registry.lastUsed).toBeNull();
    expect(readdirSync(userData)).toEqual([]);
  });

  test('a created user profile gets an id, a colour, a date and becomes the one used last', () => {
    const { registry } = UserProfileRegistry.load(userData);
    const first = registry.create({ displayName: 'Personal', needsReview: true });
    expect(first).toMatchObject({ username: 'personal', displayName: 'Personal', avatar: null, needsReview: true });
    expect(first.id).toMatch(USER_PROFILE_ID);
    expect(first.id).not.toContain('personal');
    expect(first.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(Number.isNaN(Date.parse(first.createdAt))).toBe(false);
    expect(registry.lastUsed).toBe(first.id);
    const second = registry.create({ displayName: 'Work', username: 'Work.01' });
    expect(second).toMatchObject({ username: 'Work.01', needsReview: false });
    expect(second.id).not.toBe(first.id);
    expect(second.color).not.toBe(first.color);
    expect(registry.lastUsed).toBe(first.id);
    expect(onDisk()).toMatchObject({ version: 1, lastUsed: first.id, pickerOnStart: false });
    expect(onDisk().profiles.map((p) => p.username)).toEqual(['personal', 'Work.01']);
  });

  test('a username is unique whatever its case, on create and on rename', () => {
    const { registry } = UserProfileRegistry.load(userData);
    const first = registry.create({ displayName: 'One', username: 'Bruno' });
    expect(refusal(() => registry.create({ displayName: 'Two', username: 'bruno' }))).toBe('usernameTaken');
    expect(refusal(() => registry.create({ displayName: 'Two', username: 'BRUNO' }))).toBe('usernameTaken');
    expect(refusal(() => registry.create({ displayName: 'Two', username: 'not valid' }))).toBe('usernameInvalid');
    expect(refusal(() => registry.create({ displayName: '  ', username: 'two' }))).toBe('displayNameRequired');
    const second = registry.create({ displayName: 'Two', username: 'two' });
    expect(refusal(() => registry.update(second.id, { username: 'BRUNO' }))).toBe('usernameTaken');
    expect(refusal(() => registry.update(second.id, { username: 'a b' }))).toBe('usernameInvalid');
    expect(refusal(() => registry.update(second.id, { displayName: '' }))).toBe('displayNameRequired');
    expect(refusal(() => registry.update('u000000000000', { displayName: 'x' }))).toBe('notFound');
    // Changing the case of one's own username is not a clash.
    expect(registry.update(first.id, { username: 'BRUNO' }).username).toBe('BRUNO');
    expect(registry.list()).toHaveLength(2);
    expect(registry.findByUsername('bruno')?.id).toBe(first.id);
    expect(registry.findByUsername(' Two ')?.id).toBe(second.id);
    expect(registry.findByUsername('nobody')).toBeNull();
  });

  test('a rename keeps the id, and with it the folder', () => {
    const { registry } = UserProfileRegistry.load(userData);
    const created = registry.create({ displayName: 'Personal', needsReview: true });
    const renamed = registry.update(created.id, { displayName: 'Bruno', username: 'bruno', needsReview: false });
    expect(renamed).toMatchObject({ id: created.id, displayName: 'Bruno', username: 'bruno', needsReview: false, createdAt: created.createdAt });
    expect(userProfileDir(userData, renamed.id)).toBe(userProfileDir(userData, created.id));
    expect(UserProfileRegistry.load(userData).registry.get(created.id)).toEqual(renamed);
  });

  test('what the registry hands out is a copy', () => {
    const { registry } = UserProfileRegistry.load(userData);
    const created = registry.create({ displayName: 'One' });
    registry.list()[0]!.displayName = 'Changed';
    registry.get(created.id)!.username = 'changed';
    expect(registry.get(created.id)).toMatchObject({ displayName: 'One', username: 'one' });
  });

  test('the one used last and the picker switch are kept', () => {
    const { registry } = UserProfileRegistry.load(userData);
    const first = registry.create({ displayName: 'One' });
    const second = registry.create({ displayName: 'Two' });
    registry.setLastUsed(second.id);
    registry.setLastUsed('u000000000000');
    registry.setPickerOnStart(true);
    const again = UserProfileRegistry.load(userData);
    expect(again.existed).toBe(true);
    expect(again.registry.lastUsed).toBe(second.id);
    expect(again.registry.pickerOnStart).toBe(true);
    expect(again.registry.list().map((p) => p.id)).toEqual([first.id, second.id]);
  });

  test('a file is read through a validator: bad entries are left out, a bad file is not a registry', () => {
    const good = { id: 'u0123456789ab', username: 'one', displayName: 'One', color: '#0A84FF', avatar: null, createdAt: '2026-01-01T00:00:00.000Z', needsReview: false };
    const parsed = parseRegistry({
      version: 1,
      profiles: [
        good,
        { ...good, id: 'u0123456789ac', username: 'ONE' },
        { ...good, username: 'copy-of-id' },
        { ...good, id: '../escape', username: 'escape' },
        { ...good, id: 'u0123456789ad', username: 'bad name' },
        { ...good, id: 'u0123456789ae', username: 'two', displayName: '' },
        { ...good, id: 'u0123456789af', username: 'three', color: 'red', createdAt: 'never', needsReview: 'yes' },
        null,
        'text',
      ],
      lastUsed: 'u0123456789ac',
      pickerOnStart: 'yes',
    });
    expect(parsed?.profiles.map((p) => p.id)).toEqual(['u0123456789ab', 'u0123456789af']);
    expect(parsed?.profiles[0]?.color).toBe('#0a84ff');
    expect(parsed?.profiles[1]).toMatchObject({ color: '#0a84ff', needsReview: false, createdAt: new Date(0).toISOString() });
    expect(parsed?.lastUsed).toBeNull();
    expect(parsed?.pickerOnStart).toBe(false);
    for (const bad of [null, 'x', [], {}, { version: 2, profiles: [] }, { version: 1 }, { version: 1, profiles: 'none' }, { version: 1, profiles: [{ id: 'nope' }] }]) {
      expect(parseRegistry(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(parseRegistry({ version: 1, profiles: [] })).toEqual({ version: 1, profiles: [], lastUsed: null, pickerOnStart: false });
  });
});

describe('writing the registry', () => {
  test('every change replaces the file in one step and keeps the previous content as a backup', () => {
    const { registry } = UserProfileRegistry.load(userData);
    const file = registryFile(userData);
    registry.create({ displayName: 'One' });
    expect(existsSync(backupOf(file))).toBe(false);
    const afterFirst = readFileSync(file, 'utf8');
    registry.create({ displayName: 'Two' });
    expect(readFileSync(backupOf(file), 'utf8')).toBe(afterFirst);
    expect(onDisk().profiles).toHaveLength(2);
    // No temporary file is left behind.
    expect(readdirSync(userData).sort()).toEqual(['user-profiles.json', 'user-profiles.json.bak']);
  });

  test('a file cut short or damaged falls back to the backup, which then becomes the file again', () => {
    const file = registryFile(userData);
    const first = UserProfileRegistry.load(userData).registry;
    const one = first.create({ displayName: 'One' });
    first.create({ displayName: 'Two' });
    const backup = readFileSync(backupOf(file), 'utf8');
    for (const damaged of [readFileSync(file, 'utf8').slice(0, 40), '', '{"version":1,"profiles":"x"}', 'not json']) {
      writeFileSync(file, damaged);
      writeFileSync(backupOf(file), backup);
      const messages: string[] = [];
      const { registry, existed } = UserProfileRegistry.load(userData, (message) => messages.push(message));
      expect(existed).toBe(true);
      expect(registry.list().map((p) => p.id)).toEqual([one.id]);
      expect(messages.join('\n')).toMatch(/restored from its backup/);
      // The good copy was written back without being replaced by the damaged one.
      expect(parseRegistry(JSON.parse(readFileSync(file, 'utf8')))?.profiles.map((p) => p.id)).toEqual([one.id]);
      expect(readFileSync(backupOf(file), 'utf8')).toBe(backup);
    }
  });

  test('a missing file with a backup is read from the backup', () => {
    const file = registryFile(userData);
    const first = UserProfileRegistry.load(userData).registry;
    const one = first.create({ displayName: 'One' });
    first.create({ displayName: 'Two' });
    rmSync(file);
    const { registry, existed } = UserProfileRegistry.load(userData);
    expect(existed).toBe(true);
    expect(registry.list().map((p) => p.id)).toEqual([one.id]);
  });

  test('with the file and the backup both unreadable, the list is rebuilt from the folders and the files are set aside', () => {
    const file = registryFile(userData);
    writeFileSync(file, '{{{');
    writeFileSync(backupOf(file), '');
    for (const name of ['u0123456789ab', 'ufedcba987654', 'not-an-id', 'u123']) mkdirSync(join(userProfilesRoot(userData), name), { recursive: true });
    writeFileSync(join(userProfilesRoot(userData), 'u0000000000aa'), 'a file, not a folder');
    const messages: string[] = [];
    const { registry, existed } = UserProfileRegistry.load(userData, (message) => messages.push(message));
    expect(existed).toBe(true);
    expect(registry.list().map((p) => p.id)).toEqual(['u0123456789ab', 'ufedcba987654']);
    expect(registry.list().every((p) => p.needsReview)).toBe(true);
    expect(new Set(registry.list().map((p) => usernameKey(p.username))).size).toBe(2);
    expect(messages.join('\n')).toMatch(/2 user profile\(s\) were listed again/);
    expect(readdirSync(userData).filter((name) => name.includes('.unreadable-')).length).toBe(2);
    expect(onDisk().profiles).toHaveLength(2);
  });
});

describe('atomic files', () => {
  test('the content is replaced whole and the temporary file is gone', () => {
    const file = join(userData, 'value.json');
    writeFileAtomic(file, 'first');
    writeFileAtomic(file, 'second');
    expect(readFileSync(file, 'utf8')).toBe('second');
    expect(readdirSync(userData)).toEqual(['value.json']);
    writeFileAtomic(file, 'third', { backup: true });
    expect(readFileSync(backupOf(file), 'utf8')).toBe('second');
    expect(readFileSync(file, 'utf8')).toBe('third');
  });

  test('a write that fails leaves the file as it was', () => {
    const file = join(userData, 'missing-folder', 'value.json');
    expect(() => writeFileAtomic(file, 'x')).toThrow();
    const kept = join(userData, 'kept.json');
    writeJsonAtomic(kept, { a: 1 });
    // The target is a folder: the rename fails after the temporary file was written.
    const blocked = join(userData, 'blocked');
    mkdirSync(join(blocked, 'inside'), { recursive: true });
    expect(() => writeFileAtomic(blocked, 'x')).toThrow();
    expect(readdirSync(userData).sort()).toEqual(['blocked', 'kept.json']);
    expect(JSON.parse(readFileSync(kept, 'utf8'))).toEqual({ a: 1 });
  });

  test('reading prefers the file, then the backup, and tells a missing pair from an unreadable one', () => {
    const file = join(userData, 'value.json');
    const number = (value: unknown): number | null => (typeof value === 'number' ? value : null);
    expect(readJsonWithBackup(file, number)).toEqual({ value: null, source: null, exists: false });
    writeFileSync(file, '1');
    expect(readJsonWithBackup(file, number)).toEqual({ value: 1, source: 'main', exists: true });
    writeFileSync(backupOf(file), '2');
    writeFileSync(file, '"text"');
    expect(readJsonWithBackup(file, number)).toEqual({ value: 2, source: 'backup', exists: true });
    writeFileSync(file, '{');
    expect(readJsonWithBackup(file, number)).toEqual({ value: 2, source: 'backup', exists: true });
    writeFileSync(backupOf(file), '[');
    expect(readJsonWithBackup(file, number)).toEqual({ value: null, source: null, exists: true });
  });
});
