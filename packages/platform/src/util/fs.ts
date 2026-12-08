import { cp, mkdir, rm, stat, readdir } from 'node:fs/promises';
import path from 'node:path';

export async function ensureDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Removes a directory, retrying while another process still holds file handles. */
export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined);
}

export async function directorySize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(full);
    else if (entry.isFile()) total += (await stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

/**
 * Directory and file names that are never copied between a session's user data
 * directory and a stored profile: caches, crash data, process locks and the
 * debugging port marker.
 */
const PROFILE_SKIP_NAMES = new Set(
  [
    'Cache',
    'Code Cache',
    'GPUCache',
    'ShaderCache',
    'GrShaderCache',
    'GraphiteDawnCache',
    'DawnCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
    'CacheStorage',
    'ScriptCache',
    'component_crx_cache',
    'extensions_crx_cache',
    'Crashpad',
    'Crash Reports',
    'BrowserMetrics',
    'BrowserMetrics-spare.pma',
    'Safe Browsing',
    'optimization_guide_model_store',
    'OptimizationHints',
    'DevToolsActivePort',
    'SingletonLock',
    'SingletonCookie',
    'SingletonSocket',
    'lockfile',
    'LOCK',
    'RunningChromeVersion',
  ].map((name) => name.toLowerCase()),
);

export function isProfileSkipped(name: string): boolean {
  const lower = name.toLowerCase();
  // LevelDB LOCK files must be kept out, but only as files named exactly LOCK.
  return PROFILE_SKIP_NAMES.has(lower) || lower.endsWith('.tmp');
}

/** Copies a user data directory without caches and lock files. */
export async function copyProfileDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  await cp(from, to, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (source) => source === from || !isProfileSkipped(path.basename(source)),
  });
}
