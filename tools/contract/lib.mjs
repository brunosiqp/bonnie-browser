// Shared helpers of the contract tools: locating the repository, loading the
// built packages and running a throwaway platform on loopback.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Walks up from this file to the directory holding `pnpm-workspace.yaml`. */
export function findRepoRoot(from = path.dirname(fileURLToPath(import.meta.url))) {
  let dir = from;
  for (;;) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Repository root not found (no pnpm-workspace.yaml above this file).');
    dir = parent;
  }
}

export const REPO_ROOT = findRepoRoot();

/** Imports a built file of the workspace by its path relative to the repository root. */
export async function importBuilt(relative) {
  const file = path.join(REPO_ROOT, relative);
  if (!existsSync(file)) throw new Error(`${relative} is missing. Run "pnpm -r build" first.`);
  return import(pathToFileURL(file).href);
}

/**
 * Starts a platform on 127.0.0.1 with a free port and a temporary data
 * directory. `close()` stops it and removes the directory.
 */
export async function startThrowawayPlatform(options = {}) {
  const { createPlatform } = await importBuilt('packages/platform/dist/index.js');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-contract-'));
  const platform = createPlatform({ dataDir, port: 0, scheduler: false, ...options });
  await platform.start();
  return {
    platform,
    dataDir,
    async close() {
      await platform.stop();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/** Reads `--name value` from an argument list. */
export function readFlag(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value.`);
  args.splice(index, 2);
  return value;
}
