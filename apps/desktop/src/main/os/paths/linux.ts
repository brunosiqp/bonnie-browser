import nodePath from 'node:path';
import { isInside } from './containment';
import type { OsPaths } from './types';

const SYSTEM_DIRECTORY = '/usr/bin';

const PROGRAMS: Record<string, string> = {
  'xdg-settings': `${SYSTEM_DIRECTORY}/xdg-settings`,
};

/** The XDG base directory rules: a value that is not an absolute path is ignored. */
function baseDirectory(value: string | undefined, fallback: string): string {
  return value && nodePath.posix.isAbsolute(value) ? nodePath.posix.normalize(value).replace(/(?<=.)\/+$/, '') : fallback;
}

export const paths: OsPaths = {
  flavour: 'posix',
  systemDirectory: () => SYSTEM_DIRECTORY,
  systemProgramPath(program) {
    const path = PROGRAMS[program];
    if (!path) throw new Error(`Not a system program on this platform: ${program}`);
    return path;
  },
  userDirectories(env, home) {
    return {
      config: baseDirectory(env['XDG_CONFIG_HOME'], nodePath.posix.join(home, '.config')),
      data: baseDirectory(env['XDG_DATA_HOME'], nodePath.posix.join(home, '.local', 'share')),
      cache: baseDirectory(env['XDG_CACHE_HOME'], nodePath.posix.join(home, '.cache')),
    };
  },
  isInside: (child, parent) => isInside(child, parent, 'posix'),
};
