import { realpathSync } from 'node:fs';
import nodePath from 'node:path';

type PathFlavour = 'win32' | 'posix';

function flavourOf(platform: NodeJS.Platform): PathFlavour {
  return platform === 'win32' ? 'win32' : 'posix';
}

/**
 * True when `child` is `parent` itself or lies below it. Both are made absolute first; on
 * Windows the comparison ignores case, as the file system does.
 */
export function isPathInside(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!child || !parent) return false;
  const path = nodePath[flavourOf(platform)];
  const fold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value);
  const strip = (value: string): string => (value.length > path.parse(value).root.length ? value.replace(/[\\/]+$/, '') : value);
  const inner = fold(strip(path.resolve(child)));
  const outer = fold(strip(path.resolve(parent)));
  if (inner === outer) return true;
  return inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
}

/** True when `child` lies strictly below `parent`. */
export function isPathBelow(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  return isPathInside(child, parent, platform) && !isPathInside(parent, child, platform);
}

/** The path with links resolved when it exists, the absolute path otherwise. */
export function canonicalPath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return nodePath.resolve(target);
  }
}
