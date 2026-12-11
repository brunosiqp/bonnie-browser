import { execFile, spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import nodePath from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { hostPlatform, osFor } from '../os';
import type { SystemProgram } from '../os/paths/types';

/**
 * The only place of the main process that starts other programs. Operating system helpers
 * are always started by their full path inside the system directory, with that directory as
 * the working directory, so a file of the same name anywhere else is never picked. Which
 * helpers exist and where they live is answered by the layer of the operating system.
 */

export type { SystemProgram };

/** Directory the system helpers are started from, e.g. `%SystemRoot%\System32`. */
export function systemDirectory(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = hostPlatform): string {
  return osFor(platform).paths.systemDirectory(env);
}

/** Full path of an operating system helper. Unknown names are refused. */
export function systemProgramPath(program: SystemProgram, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = hostPlatform): string {
  return osFor(platform).paths.systemProgramPath(program, env);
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
