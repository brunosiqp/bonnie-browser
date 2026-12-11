import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { isPathBelow, isPathInside } from './paths';
import { systemDirectory, systemProgramPath } from './system-exec';

const mainDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('system programs', () => {
  test('resolve to full paths inside the system directory', () => {
    const env = { SystemRoot: 'D:\\Windows' };
    expect(systemDirectory(env, 'win32')).toBe('D:\\Windows\\System32');
    expect(systemProgramPath('reg.exe', env, 'win32')).toBe('D:\\Windows\\System32\\reg.exe');
    expect(systemProgramPath('powershell.exe', env, 'win32')).toBe('D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(systemProgramPath('xdg-settings', {}, 'linux')).toBe('/usr/bin/xdg-settings');
  });

  test('fall back to the standard location when the environment gives no plain absolute path', () => {
    for (const SystemRoot of [undefined, '', '.', 'Windows', '..\\Windows', 'C:\\Users\\me\\..\\..\\Windows', '\\\\server\\share', 'C:/Windows', 'C:Windows']) {
      expect(systemDirectory({ SystemRoot }, 'win32'), String(SystemRoot)).toBe('C:\\Windows\\System32');
    }
    expect(systemDirectory({ windir: 'E:\\WinNT\\' }, 'win32')).toBe('E:\\WinNT\\System32');
  });

  test('refuse names outside the fixed list', () => {
    expect(() => systemProgramPath('cmd.exe' as never, {}, 'win32')).toThrow();
    expect(() => systemProgramPath('reg.exe', {}, 'linux')).toThrow();
  });

  test('no other source of the main process starts programs', () => {
    const offenders = sources(mainDir)
      .filter((file) => !file.endsWith('system-exec.ts'))
      .filter((file) => /child_process|\b(?:execFile|execFileSync|execSync|spawn|spawnSync|fork)\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(mainDir, file));
    expect(offenders).toEqual([]);
  });

  test('every start in the helper module uses a resolved path, never a literal name', () => {
    const text = readFileSync(join(mainDir, 'services', 'system-exec.ts'), 'utf8');
    const calls = [...text.matchAll(/\b(?:execFile|spawn)\(\s*([^,]+),/g)].map((match) => match[1]!.trim());
    // The application no longer starts a copy of itself: user profiles share one process.
    expect(calls.length).toBe(2);
    for (const target of calls) expect(target.startsWith('systemProgramPath(')).toBe(true);
    expect(text).not.toMatch(/shell:\s*true/);
  });
});

describe('path containment', () => {
  test('compares resolved paths, ignoring case on Windows only', () => {
    expect(isPathInside('C:\\Users\\Me\\AppData\\Roaming\\Bonnie\\Profiles\\work', 'c:\\users\\me\\appdata\\roaming\\bonnie', 'win32')).toBe(true);
    expect(isPathInside('C:\\Users\\Me\\AppData\\Roaming\\Bonnie', 'C:\\Users\\Me\\AppData\\Roaming\\Bonnie\\', 'win32')).toBe(true);
    expect(isPathInside('C:\\Users\\Me\\AppData\\Roaming\\Bonnie\\..\\Bonnie\\x', 'C:\\Users\\Me\\AppData\\Roaming\\Bonnie', 'win32')).toBe(true);
    expect(isPathInside('C:\\Users\\Me\\AppData\\Roaming\\Bonnie-other', 'C:\\Users\\Me\\AppData\\Roaming\\Bonnie', 'win32')).toBe(false);
    expect(isPathInside('C:\\Temp\\profile', 'C:\\Users\\Me\\AppData\\Roaming\\Bonnie', 'win32')).toBe(false);
    expect(isPathInside('C:\\Users\\Me\\AppData\\Roaming\\Bonnie\\..\\Other', 'C:\\Users\\Me\\AppData\\Roaming\\Bonnie', 'win32')).toBe(false);
    expect(isPathInside('/home/me/.config/Bonnie/x', '/home/me/.config/bonnie', 'linux')).toBe(false);
    expect(isPathInside('/home/me/.config/Bonnie/x', '/home/me/.config/Bonnie', 'linux')).toBe(true);
    expect(isPathInside('', 'C:\\x', 'win32')).toBe(false);
  });

  test('tells a path below a directory from the directory itself', () => {
    expect(isPathBelow('C:\\work\\uploads\\a.txt', 'C:\\work\\uploads', 'win32')).toBe(true);
    expect(isPathBelow('C:\\work\\uploads', 'C:\\work\\uploads', 'win32')).toBe(false);
    expect(isPathBelow('C:\\work\\uploads\\..\\secret.txt', 'C:\\work\\uploads', 'win32')).toBe(false);
    expect(isPathBelow('\\\\?\\C:\\work\\uploads\\a.txt', 'C:\\work\\uploads', 'win32')).toBe(false);
  });
});
