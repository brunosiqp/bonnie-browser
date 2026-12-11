import { describe, expect, test } from 'vitest';
import { osFor } from '../index';

describe('paths on Windows', () => {
  const { paths } = osFor('win32');

  test('system helpers resolve inside the system directory', () => {
    const env = { SystemRoot: 'D:\\Windows' };
    expect(paths.flavour).toBe('win32');
    expect(paths.systemDirectory(env)).toBe('D:\\Windows\\System32');
    expect(paths.systemProgramPath('reg.exe', env)).toBe('D:\\Windows\\System32\\reg.exe');
    expect(paths.systemProgramPath('powershell.exe', {})).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(() => paths.systemProgramPath('xdg-settings', env)).toThrow(/Not a system program/);
  });

  test('the directories of the person come from the environment when it gives plain absolute paths', () => {
    const home = 'C:\\Users\\demo';
    expect(paths.userDirectories({ APPDATA: 'D:\\Roaming\\', LOCALAPPDATA: 'D:\\Local' }, home)).toEqual({ config: 'D:\\Roaming', data: 'D:\\Local', cache: 'D:\\Local' });
    for (const value of [undefined, '', 'AppData', '..\\AppData', 'C:/AppData', '\\\\server\\share']) {
      expect(paths.userDirectories({ APPDATA: value, LOCALAPPDATA: value }, home), String(value)).toEqual({
        config: 'C:\\Users\\demo\\AppData\\Roaming',
        data: 'C:\\Users\\demo\\AppData\\Local',
        cache: 'C:\\Users\\demo\\AppData\\Local',
      });
    }
  });

  test('containment ignores case', () => {
    expect(paths.isInside('C:\\Data\\Bonnie\\x', 'c:\\data\\bonnie')).toBe(true);
    expect(paths.isInside('C:\\Data\\Bonnie-other', 'C:\\Data\\Bonnie')).toBe(false);
    expect(paths.isInside('C:\\Data\\Bonnie\\..\\Other', 'C:\\Data\\Bonnie')).toBe(false);
  });
});

describe('paths on Linux', () => {
  const { paths } = osFor('linux');

  test('the one helper is started by its absolute path', () => {
    expect(paths.flavour).toBe('posix');
    expect(paths.systemDirectory({})).toBe('/usr/bin');
    expect(paths.systemProgramPath('xdg-settings', { PATH: '/tmp/planted' })).toBe('/usr/bin/xdg-settings');
    expect(() => paths.systemProgramPath('reg.exe', {})).toThrow(/Not a system program/);
    expect(() => paths.systemProgramPath('powershell.exe', {})).toThrow(/Not a system program/);
  });

  test('the directories of the person follow the XDG base directory rules', () => {
    const home = '/home/demo';
    expect(paths.userDirectories({}, home)).toEqual({ config: '/home/demo/.config', data: '/home/demo/.local/share', cache: '/home/demo/.cache' });
    expect(paths.userDirectories({ XDG_CONFIG_HOME: '/etc/xdg-demo/', XDG_DATA_HOME: '/srv/data', XDG_CACHE_HOME: '/var/cache/demo' }, home)).toEqual({
      config: '/etc/xdg-demo',
      data: '/srv/data',
      cache: '/var/cache/demo',
    });
    // A relative value is invalid and ignored.
    expect(paths.userDirectories({ XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: './data', XDG_CACHE_HOME: '' }, home)).toEqual({
      config: '/home/demo/.config',
      data: '/home/demo/.local/share',
      cache: '/home/demo/.cache',
    });
  });

  test('containment keeps case', () => {
    expect(paths.isInside('/home/demo/.config/Bonnie/x', '/home/demo/.config/Bonnie')).toBe(true);
    expect(paths.isInside('/home/demo/.config/Bonnie/x', '/home/demo/.config/bonnie')).toBe(false);
    expect(paths.isInside('/home/demo/.config/Bonnie/', '/home/demo/.config/Bonnie')).toBe(true);
  });
});

describe('paths on a system without a layer', () => {
  const { paths } = osFor('darwin');

  test('no helper and no directory layout is assumed', () => {
    expect(() => paths.systemDirectory({})).toThrow(/No system directory/);
    for (const program of ['reg.exe', 'powershell.exe', 'xdg-settings'] as const) expect(() => paths.systemProgramPath(program, {})).toThrow(/Not a system program/);
    expect(paths.userDirectories({ XDG_CONFIG_HOME: '/x' }, '/Users/demo')).toBeNull();
  });

  test('paths are still compared', () => {
    expect(paths.isInside('/Users/demo/a/b', '/Users/demo/a')).toBe(true);
    expect(paths.isInside('/Users/demo/ab', '/Users/demo/a')).toBe(false);
  });
});
