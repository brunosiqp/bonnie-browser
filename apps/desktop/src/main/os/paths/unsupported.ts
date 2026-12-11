import { isInside } from './containment';
import type { OsPaths } from './types';

/**
 * A system the application has no layer for. No helper is ever started and no directory layout
 * is assumed. Paths are still compared, with the POSIX rules every such system shares.
 */
export const paths: OsPaths = {
  flavour: 'posix',
  systemDirectory() {
    throw new Error('No system directory is known on this platform');
  },
  systemProgramPath(program) {
    throw new Error(`Not a system program on this platform: ${program}`);
  },
  userDirectories: () => null,
  isInside: (child, parent) => isInside(child, parent, 'posix'),
};
