import { realpathSync } from 'node:fs';
import nodePath from 'node:path';
import { hostPlatform, osFor } from '../os';

/**
 * True when `child` is `parent` itself or lies below it. Both are made absolute first; on
 * Windows the comparison ignores case, as the file system does.
 */
export function isPathInside(child: string, parent: string, platform: NodeJS.Platform = hostPlatform): boolean {
  return osFor(platform).paths.isInside(child, parent);
}

/** True when `child` lies strictly below `parent`. */
export function isPathBelow(child: string, parent: string, platform: NodeJS.Platform = hostPlatform): boolean {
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
