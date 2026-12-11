// End-to-end test of the update path on Windows. Meant for a CI runner.
//
//   node tools/release/update-e2e.mjs --previous <old Bonnie-Setup.exe> [--release-dir release]
//
// 1. Installs the previous version silently.
// 2. Serves the new build from a local feed with a wrong checksum and expects the
//    installed app to refuse the download.
// 3. Serves the new build with the right checksum and expects the installed app to
//    download it, verify it, and install it when it quits.
// 4. Starts the app again and expects the new version.
//
// The test installs and replaces a real per-user installation. It refuses to run when
// Bonnie is already installed, unless --allow-existing is given.
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const previous = option('--previous');
const releaseDir = path.resolve(option('--release-dir', 'release'));
const allowExisting = args.includes('--allow-existing');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (message) => console.log(`update-e2e: ${message}`);
const fail = (message) => {
  console.error(`update-e2e: FAILED: ${message}`);
  process.exit(1);
};

if (process.platform !== 'win32') fail('this test runs on Windows only');
if (!previous || !existsSync(previous)) fail('usage: update-e2e.mjs --previous <old Bonnie-Setup.exe> [--release-dir release]');

const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

/** The per-user installation of Bonnie as the uninstall registry describes it, or null. */
export function findInstallation() {
  let output;
  try {
    output = execFileSync('reg', ['query', UNINSTALL_KEY, '/s'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
  for (const block of output.split(/\r?\n\r?\n/)) {
    const value = (name) => new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(.*)$`, 'm').exec(block)?.[1]?.trim();
    if (!/^Bonnie\b/.test(value('DisplayName') ?? '')) continue;
    const location = (value('InstallLocation') ?? '').replace(/^"|"$/g, '');
    if (!location) continue;
    return { version: value('DisplayVersion') ?? '', exe: path.join(location, 'Bonnie.exe') };
  }
  return null;
}

/** The installation by where a per-user installer puts it, for a registry that does not describe it. */
function findInstallationOnDisk() {
  const programs = path.join(process.env.LOCALAPPDATA ?? '', 'Programs');
  let names = [];
  try {
    names = readdirSync(programs);
  } catch {
    return null;
  }
  for (const name of names) {
    const exe = path.join(programs, name, 'Bonnie.exe');
    if (!existsSync(exe)) continue;
    let version = '';
    try {
      version = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:BONNIE_EXE).VersionInfo.ProductVersion'], {
        encoding: 'utf8',
        env: { ...process.env, BONNIE_EXE: exe },
      })
        .trim()
        .replace(/^(\d+\.\d+\.\d+)\.0$/, '$1');
    } catch {
      // The version stays unknown.
    }
    return { version, exe };
  }
  return null;
}

function readLogs(userData) {
  const directory = path.join(userData, 'logs');
  try {
    return readdirSync(directory)
      .map((name) => readFileSync(path.join(directory, name), 'utf8'))
      .join('\n');
  } catch {
    return '';
  }
}

async function waitForLog(userData, pattern, seconds) {
  for (let elapsed = 0; elapsed < seconds * 2; elapsed += 1) {
    const text = readLogs(userData);
    if (pattern.test(text)) return text;
    await sleep(500);
  }
  return null;
}

function isRunning(pid) {
  try {
    return execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8' }).includes(String(pid));
  } catch {
    return false;
  }
}

function launch(exe, userData, feed) {
  return spawn(exe, [], {
    env: {
      ...process.env,
      BONNIE_USER_DATA: userData,
      BONNIE_NO_REGISTER: '1',
      BONNIE_PLATFORM: '0',
      BONNIE_UPDATE_URL: feed,
      BONNIE_UPDATE_DELAY_MS: '1500',
    },
    stdio: 'ignore',
    detached: true,
  });
}

function serveFeed(manifest) {
  const requested = [];
  const server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? '/').split('?')[0].slice(1));
    requested.push(name);
    if (name === 'latest.yml') {
      response.setHeader('content-type', 'text/yaml');
      return void response.end(manifest);
    }
    const file = path.join(releaseDir, path.basename(name));
    if (!existsSync(file)) {
      response.statusCode = 404;
      return void response.end();
    }
    response.setHeader('content-length', statSync(file).size);
    response.setHeader('accept-ranges', 'none');
    createReadStream(file).pipe(response);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        requested,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      }),
    ),
  );
}

const manifest = readFileSync(path.join(releaseDir, 'latest.yml'), 'utf8');
const newVersion = /^version: (.+)$/m.exec(manifest)?.[1]?.trim();
const installerName = /^path: (.+)$/m.exec(manifest)?.[1]?.trim();
if (!newVersion || !installerName) fail('latest.yml has no version or path');
if (!existsSync(path.join(releaseDir, installerName))) fail(`${installerName} is not in ${releaseDir}`);

if (findInstallation() && !allowExisting) {
  console.error('update-e2e: Bonnie is already installed here. This test replaces the installation; run it on a CI runner.');
  process.exit(2);
}

step(`installing the previous version from ${path.basename(previous)}`);
execFileSync(previous, ['/S'], { stdio: 'inherit' });
let installed = null;
for (let attempt = 0; attempt < 120 && !(installed && existsSync(installed.exe)); attempt += 1) {
  await sleep(1000);
  installed = findInstallation() ?? findInstallationOnDisk();
}
if (!installed || !existsSync(installed.exe)) {
  try {
    console.error(execFileSync('reg', ['query', UNINSTALL_KEY, '/s'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch (error) {
    console.error(`update-e2e: the uninstall key cannot be read: ${error.message}`);
  }
  try {
    console.error(readdirSync(path.join(process.env.LOCALAPPDATA ?? '', 'Programs')).join(', '));
  } catch {
    console.error('update-e2e: no per-user Programs directory');
  }
  fail('the previous version did not install');
}
const oldVersion = installed.version;
step(`installed ${oldVersion} at ${installed.exe}; the feed offers ${newVersion}`);
if (oldVersion === newVersion) fail('the previous version and the new version are the same');

// ---------------------------------------------------------------- wrong checksum
{
  const zeros = Buffer.alloc(64).toString('base64');
  const feed = await serveFeed(manifest.replace(/^(\s*sha512: ).+$/gm, `$1${zeros}`));
  const userData = mkdtempSync(path.join(tmpdir(), 'bonnie-update-bad-'));
  const child = launch(installed.exe, userData, feed.url);
  const log = await waitForLog(userData, /checksum mismatch/i, 600);
  const downloaded = /has been downloaded/i.test(readLogs(userData));
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* already gone */
  }
  feed.close();
  await sleep(3000);
  if (!log) fail(`a download with a wrong checksum was not refused\n${readLogs(userData).slice(-4000)}`);
  if (downloaded) fail('a download with a wrong checksum was accepted');
  if ((findInstallation() ?? findInstallationOnDisk())?.version !== oldVersion) fail('the installation changed after a refused download');
  step('a download with a wrong checksum is refused and nothing is installed');
  rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

// ---------------------------------------------------------------- real update
const feed = await serveFeed(manifest);
const userData = mkdtempSync(path.join(tmpdir(), 'bonnie-update-'));
const child = launch(installed.exe, userData, feed.url);
if (!(await waitForLog(userData, new RegExp(`Found version ${newVersion.replaceAll('.', '\\.')}`), 120))) {
  fail(`the installed app did not find ${newVersion} on the feed\n${readLogs(userData).slice(-4000)}`);
}
step('the installed app found the new version');
if (!(await waitForLog(userData, /has been downloaded/i, 900))) {
  fail(`the download did not complete\n${readLogs(userData).slice(-4000)}`);
}
if (/checksum mismatch/i.test(readLogs(userData))) fail('the checksum of the real download did not verify');
step(`downloaded and verified (requests: ${[...new Set(feed.requested)].join(', ')})`);

// Closing the windows quits the app, and the pending update is installed on quit.
// Without /F the windows are asked to close. taskkill reports the helper processes it
// could not ask, so its status says nothing; the wait below is the check.
try {
  execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'ignore' });
} catch {
  /* decided by the wait */
}
for (let attempt = 0; attempt < 60 && isRunning(child.pid); attempt += 1) await sleep(500);
if (isRunning(child.pid)) fail('the app did not quit when its windows were closed');
step('the app quit; waiting for the installer');
let updated = null;
for (let attempt = 0; attempt < 300; attempt += 1) {
  await sleep(1000);
  updated = findInstallation() ?? findInstallationOnDisk();
  if (updated?.version === newVersion && existsSync(updated.exe)) break;
}
feed.close();
if (updated?.version !== newVersion) fail(`the installation is still ${updated?.version ?? 'missing'}, expected ${newVersion}`);
await sleep(5000);
const productVersion = execFileSync(
  'powershell',
  ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${updated.exe.replaceAll("'", "''")}').VersionInfo.ProductVersion`],
  { encoding: 'utf8' },
).trim();
if (!productVersion.startsWith(newVersion)) fail(`Bonnie.exe reports ${productVersion}, expected ${newVersion}`);
step(`installed ${newVersion}`);

// ---------------------------------------------------------------- start again
const secondData = mkdtempSync(path.join(tmpdir(), 'bonnie-update-after-'));
const idle = await serveFeed(manifest);
const reopened = launch(updated.exe, secondData, idle.url);
const upToDate = await waitForLog(secondData, /update check: Bonnie is up to date|Update for version .* is not available/i, 120);
const alive = isRunning(reopened.pid);
try {
  execFileSync('taskkill', ['/PID', String(reopened.pid), '/T', '/F'], { stdio: 'ignore' });
} catch {
  /* already gone */
}
idle.close();
if (!alive) fail('the new version did not stay running');
if (!upToDate) fail(`the new version did not report that it is up to date\n${readLogs(secondData).slice(-4000)}`);
step(`the app starts on ${newVersion} and reports that it is up to date`);
console.log(`update-e2e: ok (${oldVersion} -> ${newVersion})`);
process.exit(0);
