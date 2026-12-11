import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { hostOs, hostPlatform, osFor } from './index';

const osDir = dirname(fileURLToPath(import.meta.url));
const mainDir = join(osDir, '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('the layer of the operating system', () => {
  test('is chosen by platform, and unknown systems get the one that refuses', () => {
    expect(osFor('win32').name).toBe('win32');
    expect(osFor('linux').name).toBe('linux');
    for (const platform of ['darwin', 'freebsd', 'openbsd', 'sunos', 'aix', 'android'] as const) expect(osFor(platform).name, platform).toBe('unsupported');
    expect(hostOs).toBe(osFor(hostPlatform));
  });

  test('only Windows draws translucent windows', () => {
    expect(osFor('win32').translucentWindows).toBe(true);
    expect(osFor('linux').translucentWindows).toBe(false);
    expect(osFor('darwin').translucentWindows).toBe(false);
  });

  test('every module has a file per system', () => {
    for (const module of ['paths', 'key-protection', 'default-browser', 'shortcuts-mod', 'downloads']) {
      const files = readdirSync(join(osDir, module));
      for (const file of ['win32.ts', 'linux.ts', 'unsupported.ts']) expect(files, `${module}/${file}`).toContain(file);
    }
    expect(readdirSync(join(osDir, 'user-verification'))).toContain('unsupported.ts');
  });
});

/**
 * Files outside the layer that may still read the platform, each with the reason. An entry
 * that no longer applies fails the test, so the list cannot outlive its reasons.
 */
const PLATFORM_READS_ALLOWED: Record<string, string> = {};

const PLATFORM_READ = [
  /\bprocess\s*(?:\?\.|\.)\s*platform\b/,
  /\bprocess\s*\[\s*['"`]platform['"`]\s*\]/,
  // os.platform(), and platform() imported from the os module.
  /\bplatform\s*\(\s*\)/,
  /\{[^}]*\bplatform\b[^}]*\}\s*=\s*process\b/,
];

/** Comparing the platform by hand is a platform check too, whatever the value came through. */
const PLATFORM_COMPARED = /\bhostPlatform\s*[!=]==?|[!=]==?\s*hostPlatform\b|\bhostOs\.name\s*[!=]==?|\bswitch\s*\(\s*hostPlatform\s*\)/;

describe('platform checks in the main process', () => {
  const outside = sources(mainDir).filter((file) => !file.startsWith(osDir + sep));
  const key = (file: string): string => relative(mainDir, file).split(sep).join('/');

  test('the platform is read only inside the layer', () => {
    const offenders = outside.filter((file) => PLATFORM_READ.some((pattern) => pattern.test(readFileSync(file, 'utf8')))).map(key);
    expect(offenders.filter((file) => !Object.hasOwn(PLATFORM_READS_ALLOWED, file))).toEqual([]);
    // Every exception still exists and still needs to be one.
    expect(Object.keys(PLATFORM_READS_ALLOWED).filter((file) => !offenders.includes(file))).toEqual([]);
    for (const reason of Object.values(PLATFORM_READS_ALLOWED)) expect(reason.length).toBeGreaterThan(20);
  });

  test('nothing outside the layer compares the platform by hand', () => {
    expect(outside.filter((file) => PLATFORM_COMPARED.test(readFileSync(file, 'utf8'))).map(key)).toEqual([]);
  });

  test('the patterns catch the ways a platform is read', () => {
    for (const text of ["if (process.platform === 'win32')", "process['platform']", 'process?.platform', 'os.platform()', "import { platform } from 'node:os'; platform()", 'const { platform } = process;']) {
      expect(PLATFORM_READ.some((pattern) => pattern.test(text)), text).toBe(true);
    }
    for (const text of ['platform: NodeJS.Platform = hostPlatform', 'this.platform = hooks', 'osFor(platform).paths', 'ctx.platform?.info()']) {
      expect(PLATFORM_READ.some((pattern) => pattern.test(text)), text).toBe(false);
    }
    expect(PLATFORM_COMPARED.test("hostPlatform === 'win32'")).toBe(true);
    expect(PLATFORM_COMPARED.test("hostOs.name !== 'linux'")).toBe(true);
  });
});
