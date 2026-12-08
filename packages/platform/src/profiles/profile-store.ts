import { rename } from 'node:fs/promises';
import path from 'node:path';
import type { Store } from '../store/store.js';
import { copyProfileDir, pathExists, removeDir } from '../util/fs.js';
import { newId, sha256 } from '../util/ids.js';

/**
 * Stored browser profiles. A profile is a copy of a session's user data
 * directory without caches; sessions always run on their own copy, never on
 * the stored directory itself.
 */
export class ProfileStore {
  constructor(private readonly store: Store) {}

  /** Profile names are user input, so the directory name is derived, not reused. */
  dirFor(name: string): string {
    return path.join(this.store.paths.profiles, sha256(name).slice(0, 32));
  }

  hasData(name: string): Promise<boolean> {
    return pathExists(this.dirFor(name));
  }

  async restoreInto(name: string, userDataDir: string): Promise<boolean> {
    const source = this.dirFor(name);
    if (!(await pathExists(source))) return false;
    await copyProfileDir(source, userDataDir);
    return true;
  }

  /** Replaces the stored profile with the contents of a (stopped) user data directory. */
  async saveFrom(userDataDir: string, name: string): Promise<void> {
    const target = this.dirFor(name);
    const staging = `${target}.${newId()}.tmp`;
    await copyProfileDir(userDataDir, staging);
    await removeDir(target);
    await rename(staging, target);
  }

  async remove(name: string): Promise<void> {
    await removeDir(this.dirFor(name));
  }
}
