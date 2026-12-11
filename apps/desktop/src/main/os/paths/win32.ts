import nodePath from 'node:path';
import { isInside } from './containment';
import type { OsPaths } from './types';

const PROGRAMS: Record<string, string[]> = {
  'reg.exe': ['reg.exe'],
  'powershell.exe': ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
};

/** A drive-rooted path without relative segments, e.g. `C:\Windows`. */
function plainRoot(value: string | undefined): string | null {
  if (!value || !/^[A-Za-z]:\\[^<>:"|?*\r\n/]*$/.test(value)) return null;
  const trimmed = value.replace(/\\+$/, '');
  return nodePath.win32.normalize(trimmed) === trimmed ? trimmed : null;
}

/** `%SystemRoot%\System32`, taken from the environment only when it is a plain absolute path. */
function systemDirectory(env: NodeJS.ProcessEnv): string {
  const root = plainRoot(env['SystemRoot']) ?? plainRoot(env['windir']) ?? 'C:\\Windows';
  return nodePath.win32.join(root, 'System32');
}

export const paths: OsPaths = {
  flavour: 'win32',
  systemDirectory,
  systemProgramPath(program, env) {
    const parts = PROGRAMS[program];
    if (!parts) throw new Error(`Not a system program on this platform: ${program}`);
    return nodePath.win32.join(systemDirectory(env), ...parts);
  },
  userDirectories(env, home) {
    const roaming = plainRoot(env['APPDATA']) ?? nodePath.win32.join(home, 'AppData', 'Roaming');
    const local = plainRoot(env['LOCALAPPDATA']) ?? nodePath.win32.join(home, 'AppData', 'Local');
    return { config: roaming, data: local, cache: local };
  },
  isInside: (child, parent) => isInside(child, parent, 'win32'),
};
