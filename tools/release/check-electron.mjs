// Compares the Electron version in the lockfile with the published releases.
//
//   node tools/release/check-electron.mjs            prints a JSON report
//   node tools/release/check-electron.mjs --strict   also exits 1 when an update is due
//
// The report says whether a newer patch exists on the same major line, whether
// that patch brings a newer Chromium or mentions a security fix, and whether
// the major line is still supported (Electron supports the latest three).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RELEASES_URL = process.env.ELECTRON_RELEASES_URL ?? 'https://releases.electronjs.org/releases.json';
const SUPPORTED_MAJORS = 3;

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : null;
}

export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let index = 0; index < 3; index += 1) {
    if (x[index] !== y[index]) return x[index] - y[index];
  }
  return 0;
}

export function lockedElectronVersion(lockText) {
  const match = /^\s+electron@(\d+\.\d+\.\d+)[:(]/m.exec(lockText);
  if (!match) throw new Error('No electron entry found in pnpm-lock.yaml.');
  return match[1];
}

/**
 * @param {string} current the version in use
 * @param {Array<{version: string, date?: string, chrome?: string}>} releases every published release
 * @param {(version: string) => Promise<string>} notesOf release notes of a version, for the security check
 */
export async function evaluate(current, releases, notesOf = async () => '') {
  const stable = releases.filter((release) => parseVersion(release.version));
  const major = parseVersion(current)[0];
  const latestMajor = Math.max(...stable.map((release) => parseVersion(release.version)[0]));
  const line = stable
    .filter((release) => parseVersion(release.version)[0] === major)
    .sort((a, b) => compareVersions(b.version, a.version));
  const latest = line[0] ?? { version: current };
  const mine = line.find((release) => release.version === current);
  const newer = line.filter((release) => compareVersions(release.version, current) > 0);

  let security = false;
  const reasons = [];
  if (newer.length > 0 && mine?.chrome && latest.chrome && mine.chrome !== latest.chrome) {
    security = true;
    reasons.push(`Chromium ${mine.chrome} -> ${latest.chrome}`);
  }
  for (const release of newer) {
    const notes = await notesOf(release.version).catch(() => '');
    if (/security|CVE-\d{4}-\d+/i.test(notes)) {
      security = true;
      reasons.push(`release notes of ${release.version} mention a security fix`);
    }
  }
  const supported = major > latestMajor - SUPPORTED_MAJORS;
  if (!supported) reasons.push(`Electron ${major} is no longer supported (latest major is ${latestMajor})`);

  return {
    current,
    latestInLine: latest.version,
    latestInLineDate: latest.date ?? null,
    chromium: { current: mine?.chrome ?? null, latest: latest.chrome ?? null },
    latestMajor,
    supported,
    updateAvailable: newer.length > 0,
    security,
    reasons,
    actionNeeded: newer.length > 0 || !supported,
  };
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'electron-release-check' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function releaseNotes(version) {
  const release = await fetchJson(`https://api.github.com/repos/electron/electron/releases/tags/v${version}`);
  return String(release.body ?? '');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const current = lockedElectronVersion(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'));
  const report = await evaluate(current, await fetchJson(RELEASES_URL), releaseNotes);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (process.argv.includes('--strict') && report.actionNeeded) process.exitCode = 1;
}
