// Checks that a packaged build notices a newer version on a generic update feed.
//   node tools/release/check-update-feed.mjs <path to unpacked Bonnie.exe> <path to latest.yml>
// The feed advertises version 99.0.0; the installer download is stalled on purpose so nothing
// is ever installed. The app runs on a throwaway profile and is terminated afterwards.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [exe, latestYml] = process.argv.slice(2);
if (!exe || !latestYml) {
  console.error('usage: check-update-feed.mjs <Bonnie.exe> <latest.yml>');
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const manifest = readFileSync(latestYml, 'utf8').replace(/^version: .*$/m, 'version: 99.0.0');
let installerRequested = false;
const server = createServer((req, res) => {
  if (req.url?.startsWith('/latest.yml')) {
    res.setHeader('content-type', 'text/yaml');
    res.end(manifest);
  } else {
    // Never serve the installer: hold the connection open until the test ends.
    installerRequested = true;
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const feed = `http://127.0.0.1:${server.address().port}/`;
const userData = mkdtempSync(join(tmpdir(), 'bonnie-update-'));
const child = spawn(exe, [], {
  env: { ...process.env, BONNIE_USER_DATA: userData, BONNIE_NO_REGISTER: '1', BONNIE_OFFLINE: '1', BONNIE_PLATFORM: '0', BONNIE_UPDATE_URL: feed, BONNIE_UPDATE_DELAY_MS: '1500' },
  stdio: 'ignore',
});
let found = false;
const logDir = join(userData, 'logs');
for (let i = 0; i < 80 && !found; i++) {
  await sleep(500);
  try {
    found = readdirSync(logDir).some((name) => /Found version 99\.0\.0/.test(readFileSync(join(logDir, name), 'utf8')));
  } catch {
    /* the log directory appears a moment after start */
  }
}
child.kill();
server.closeAllConnections();
server.close();
await sleep(1500);
try {
  rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
} catch {
  /* the OS may still hold a handle */
}
console.log(found ? `ok: the build found version 99.0.0 on the feed (installer requested: ${installerRequested})` : 'FAILED: the build did not report the newer version');
process.exit(found ? 0 : 1);
