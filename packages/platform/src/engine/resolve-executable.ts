import { existsSync } from 'node:fs';
import path from 'node:path';

export interface ResolveExecutableOptions {
  /** Explicit path from settings. Wins over everything else. */
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
}

export interface ResolvedExecutable {
  path: string;
  source: 'option' | 'env' | 'chrome' | 'edge' | 'chromium';
}

function windowsCandidates(env: NodeJS.ProcessEnv): Array<[ResolvedExecutable['source'], string]> {
  const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(
    (root): root is string => Boolean(root),
  );
  const out: Array<[ResolvedExecutable['source'], string]> = [];
  for (const root of roots) out.push(['chrome', path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')]);
  for (const root of roots) out.push(['edge', path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]);
  for (const root of roots) out.push(['chromium', path.win32.join(root, 'Chromium', 'Application', 'chrome.exe')]);
  return out;
}

function macCandidates(env: NodeJS.ProcessEnv): Array<[ResolvedExecutable['source'], string]> {
  const home = env['HOME'] ?? '';
  const apps = ['/Applications', ...(home ? [path.posix.join(home, 'Applications')] : [])];
  const out: Array<[ResolvedExecutable['source'], string]> = [];
  for (const dir of apps) out.push(['chrome', `${dir}/Google Chrome.app/Contents/MacOS/Google Chrome`]);
  for (const dir of apps) out.push(['edge', `${dir}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`]);
  for (const dir of apps) out.push(['chromium', `${dir}/Chromium.app/Contents/MacOS/Chromium`]);
  return out;
}

function linuxCandidates(): Array<[ResolvedExecutable['source'], string]> {
  return [
    ['chrome', '/usr/bin/google-chrome'],
    ['chrome', '/usr/bin/google-chrome-stable'],
    ['chrome', '/opt/google/chrome/chrome'],
    ['edge', '/usr/bin/microsoft-edge'],
    ['edge', '/usr/bin/microsoft-edge-stable'],
    ['edge', '/opt/microsoft/msedge/msedge'],
    ['chromium', '/usr/bin/chromium'],
    ['chromium', '/usr/bin/chromium-browser'],
    ['chromium', '/snap/bin/chromium'],
  ];
}

/**
 * Finds a Chromium-family executable: explicit option, then the
 * `BONNIE_CHROMIUM` environment variable, then Google Chrome, then Microsoft
 * Edge (then plain Chromium) in the default install locations.
 * An explicit option or environment value that does not exist is an error
 * rather than a silent fallback.
 */
export function resolveChromiumExecutable(options: ResolveExecutableOptions = {}): ResolvedExecutable | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;

  if (options.executablePath) {
    if (!exists(options.executablePath)) {
      throw new Error(`Browser executable not found: ${options.executablePath}`);
    }
    return { path: options.executablePath, source: 'option' };
  }
  const fromEnv = env['BONNIE_CHROMIUM'];
  if (fromEnv) {
    if (!exists(fromEnv)) throw new Error(`BONNIE_CHROMIUM points to a missing file: ${fromEnv}`);
    return { path: fromEnv, source: 'env' };
  }
  const candidates =
    platform === 'win32' ? windowsCandidates(env) : platform === 'darwin' ? macCandidates(env) : linuxCandidates();
  for (const [source, candidate] of candidates) {
    if (exists(candidate)) return { path: candidate, source };
  }
  return null;
}
