import { execFile, spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import nodePath from 'node:path';
import type { Readable, Writable } from 'node:stream';

/**
 * The only place of the main process that starts other programs. Operating system helpers
 * are always started by their full path inside the system directory, with that directory as
 * the working directory, so a file of the same name anywhere else is never picked.
 */

export type SystemProgram = 'reg.exe' | 'powershell.exe' | 'xdg-settings';

const WINDOWS_PROGRAMS: Record<string, string[]> = {
  'reg.exe': ['reg.exe'],
  'powershell.exe': ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
};

const POSIX_PROGRAMS: Record<string, string> = {
  'xdg-settings': '/usr/bin/xdg-settings',
};

/** A drive-rooted path without relative segments, e.g. `C:\Windows`. */
function plainWindowsRoot(value: string | undefined): string | null {
  if (!value || !/^[A-Za-z]:\\[^<>:"|?*\r\n/]*$/.test(value)) return null;
  const trimmed = value.replace(/\\+$/, '');
  return nodePath.win32.normalize(trimmed) === trimmed ? trimmed : null;
}

/** `%SystemRoot%\System32`, taken from the environment only when it is a plain absolute path. */
export function systemDirectory(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return '/usr/bin';
  const root = plainWindowsRoot(env['SystemRoot']) ?? plainWindowsRoot(env['windir']) ?? 'C:\\Windows';
  return nodePath.win32.join(root, 'System32');
}

/** Full path of an operating system helper. Unknown names are refused. */
export function systemProgramPath(program: SystemProgram, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const parts = WINDOWS_PROGRAMS[program];
    if (!parts) throw new Error(`Not a system program on this platform: ${program}`);
    return nodePath.win32.join(systemDirectory(env, platform), ...parts);
  }
  const path = POSIX_PROGRAMS[program];
  if (!path) throw new Error(`Not a system program on this platform: ${program}`);
  return path;
}

/** Runs a system helper to completion and resolves with what it printed. */
export function runSystemProgram(program: SystemProgram, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(systemProgramPath(program), args, { cwd: systemDirectory(), windowsHide: true, shell: false }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Starts a system helper with piped input and output; error output is discarded. */
export function spawnSystemProgram(program: SystemProgram, args: string[]): ChildProcessByStdio<Writable, Readable, null> {
  return spawn(systemProgramPath(program), args, {
    cwd: systemDirectory(),
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
}

/** Starts another instance of this application, detached from the current one. */
export function spawnApplication(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const executable = process.execPath;
  if (!nodePath.isAbsolute(executable)) throw new Error('The application path is not absolute.');
  const child = spawn(executable, args, { cwd: nodePath.dirname(executable), detached: true, stdio: 'ignore', shell: false, env });
  child.unref();
  return child;
}
