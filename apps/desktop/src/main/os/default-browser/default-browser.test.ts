import { describe, expect, test, vi } from 'vitest';
import { osFor } from '../index';
import type { SystemProgram } from '../paths/types';
import { DESKTOP_FILE_ID } from './linux';
import type { DefaultBrowserHost } from './types';
import { CLIENT_NAME, PROG_ID, registryEntries, registryKeysToRemove } from './win32';

/** A host whose helper fails with `runError` when given, and that answers for the schemes `isDefault` accepts. */
function fakeHost(options: { runError?: string; isDefault?: (scheme: string) => boolean } = {}) {
  return {
    run: vi.fn(async (_program: SystemProgram, _args: string[]) => {
      if (options.runError) throw new Error(options.runError);
      return { stdout: '', stderr: '' };
    }),
    isDefaultProtocolClient: vi.fn((scheme: string) => (options.isDefault ? options.isDefault(scheme) : true)),
    openExternal: vi.fn(async (_url: string) => undefined),
  } satisfies DefaultBrowserHost;
}

const exe = 'C:\\Program Files\\Bonnie\\Bonnie.exe';

describe('default browser on Windows', () => {
  const { defaultBrowser } = osFor('win32');

  test('the registration is per user and passes an address after a double dash', () => {
    const entries = registryEntries(exe);
    expect(entries.every((entry) => entry.key.startsWith('HKCU\\'))).toBe(true);
    expect(entries.find((entry) => entry.key.endsWith(`${PROG_ID}\\shell\\open\\command`))?.value).toBe(`"${exe}" -- "%1"`);
    expect(entries.filter((entry) => entry.key.endsWith('URLAssociations')).map((entry) => entry.name)).toEqual(['http', 'https']);
    expect(entries.find((entry) => entry.key === 'HKCU\\Software\\RegisteredApplications')?.name).toBe(CLIENT_NAME);
  });

  test('registering writes every entry with the registry helper', async () => {
    const host = fakeHost();
    expect(await defaultBrowser.register(host, exe)).toBe('registered');
    const entries = registryEntries(exe);
    expect(host.run).toHaveBeenCalledTimes(entries.length);
    expect(host.run.mock.calls.every(([program, args]) => program === 'reg.exe' && args[0] === 'add' && args.at(-1) === '/f')).toBe(true);
    expect(host.run.mock.calls[0]![1]).toEqual(['add', entries[0]!.key, '/ve', '/t', 'REG_SZ', '/d', 'Bonnie Browser', '/f']);
    expect(host.run.mock.calls.some(([, args]) => args.includes('/v') && args.includes('ApplicationName'))).toBe(true);
  });

  test('a registry that cannot be written is reported', async () => {
    const host = fakeHost({ runError: 'access denied' });
    expect(await defaultBrowser.register(host, exe)).toBe('failed');
  });

  test('unregistering removes the keys and goes on when one is already gone', async () => {
    const host = fakeHost({ runError: 'not found' });
    await expect(defaultBrowser.unregister(host)).resolves.toBeUndefined();
    const deleted = host.run.mock.calls.map(([, args]) => args);
    expect(deleted.slice(0, 2)).toEqual(registryKeysToRemove().map((key) => ['delete', key, '/f']));
    expect(deleted[2]).toEqual(['delete', 'HKCU\\Software\\RegisteredApplications', '/v', CLIENT_NAME, '/f']);
  });

  test('asking to be the default registers and opens the settings of the system on this application', async () => {
    const host = fakeHost();
    expect(await defaultBrowser.requestDefault(host, exe)).toBe('settings-opened');
    expect(host.run).toHaveBeenCalled();
    expect(host.openExternal).toHaveBeenCalledWith('ms-settings:defaultapps?registeredAppUser=Bonnie');
  });

  test('is the default only when it answers for both schemes', () => {
    expect(defaultBrowser.isDefault(fakeHost())).toBe(true);
    expect(defaultBrowser.isDefault(fakeHost({ isDefault: (scheme) => scheme === 'http' }))).toBe(false);
  });
});

describe('default browser on Linux', () => {
  const { defaultBrowser } = osFor('linux');

  test('a start writes nothing and changes no choice of the person', async () => {
    const host = fakeHost();
    expect(await defaultBrowser.register(host, '/opt/Bonnie/bonnie')).toBe('not-needed');
    await defaultBrowser.unregister(host);
    expect(host.run).not.toHaveBeenCalled();
    expect(host.openExternal).not.toHaveBeenCalled();
  });

  test('asking to be the default goes through xdg-settings with the desktop entry of the package', async () => {
    const host = fakeHost();
    expect(DESKTOP_FILE_ID).toBe('io.github.brunosiqp.Bonnie.desktop');
    expect(await defaultBrowser.requestDefault(host, '/opt/Bonnie/bonnie')).toBe('set');
    expect(host.run.mock.calls).toEqual([['xdg-settings', ['set', 'default-web-browser', DESKTOP_FILE_ID]]]);
  });

  test('a missing or failing helper is reported, not hidden', async () => {
    const host = fakeHost({ runError: 'ENOENT' });
    expect(await defaultBrowser.requestDefault(host, '/opt/Bonnie/bonnie')).toBe('failed');
  });

  test('is the default only when it answers for both schemes', () => {
    expect(defaultBrowser.isDefault(fakeHost())).toBe(true);
    expect(defaultBrowser.isDefault(fakeHost({ isDefault: () => false }))).toBe(false);
  });
});

describe('default browser on a system without a layer', () => {
  const { defaultBrowser } = osFor('freebsd');

  test('nothing is run and every answer says so', async () => {
    const host = fakeHost();
    expect(await defaultBrowser.register(host, '/x')).toBe('unsupported');
    expect(await defaultBrowser.requestDefault(host, '/x')).toBe('unsupported');
    await defaultBrowser.unregister(host);
    expect(defaultBrowser.isDefault(host)).toBe(false);
    expect(host.run).not.toHaveBeenCalled();
    expect(host.openExternal).not.toHaveBeenCalled();
    expect(host.isDefaultProtocolClient).not.toHaveBeenCalled();
  });
});
