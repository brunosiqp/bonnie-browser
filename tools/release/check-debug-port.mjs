// Checks that a packaged build refuses to open a debugging port on the default profile,
// still opens one on an explicit profile directory, and never opens the runtime inspector
// (--inspect, --inspect-brk, --inspect-port, NODE_OPTIONS), not even on an explicit one.
//
//   node tools/release/check-debug-port.mjs <path to unpacked Bonnie.exe>
//
// The first half starts the app on the default profile of the current user, so the
// script only runs on a CI runner (CI=true) unless --allow-default-profile is given.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exe = process.argv[2];
if (!exe) {
  console.error('usage: check-debug-port.mjs <Bonnie.exe> [--allow-default-profile]');
  process.exit(2);
}
if (process.env.CI !== 'true' && !process.argv.includes('--allow-default-profile')) {
  console.error('check-debug-port: this starts the app on the default profile; run it on a CI runner.');
  process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function answers(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function run(extraEnv, seconds) {
  const port = await freePort();
  const child = spawn(exe, [`--remote-debugging-port=${port}`], {
    env: { ...process.env, BONNIE_NO_REGISTER: '1', BONNIE_PLATFORM: '0', BONNIE_OFFLINE: '1', BONNIE_UPDATE_DELAY_MS: '3600000', ...extraEnv },
    stdio: 'ignore',
  });
  let open = false;
  for (let elapsed = 0; elapsed < seconds * 2 && !open; elapsed += 1) {
    await sleep(500);
    open = await answers(port);
  }
  const alive = child.exitCode === null;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  await sleep(2500);
  return { open, alive };
}

const refused = await run({}, 20);
if (!refused.alive) {
  console.error('check-debug-port: FAILED: the app did not stay running on the default profile');
  process.exit(1);
}
if (refused.open) {
  console.error('check-debug-port: FAILED: the default profile opened a debugging port');
  process.exit(1);
}
console.log('check-debug-port: the default profile ignores --remote-debugging-port');

const profile = mkdtempSync(path.join(tmpdir(), 'bonnie-debug-port-'));
const allowed = await run({ BONNIE_USER_DATA: profile }, 40);
rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
if (!allowed.open) {
  console.error('check-debug-port: FAILED: an explicit profile directory did not open the port (the end-to-end tests depend on it)');
  process.exit(1);
}
console.log('check-debug-port: an explicit profile directory still opens it');

// The runtime inspector is switched off in the shipped executable itself, so it stays closed
// on every profile, an explicit one included, whichever way it is asked for.
async function inspectorAnswers(flag, extraEnv = {}) {
  const port = await freePort();
  const inspectorProfile = mkdtempSync(path.join(tmpdir(), 'bonnie-inspect-'));
  const child = spawn(exe, flag ? [`${flag}=${port}`] : [], {
    env: {
      ...process.env,
      BONNIE_USER_DATA: inspectorProfile,
      BONNIE_NO_REGISTER: '1',
      BONNIE_PLATFORM: '0',
      BONNIE_OFFLINE: '1',
      BONNIE_UPDATE_DELAY_MS: '3600000',
      ...Object.fromEntries(Object.entries(extraEnv).map(([name, value]) => [name, value.replace('{port}', String(port))])),
    },
    stdio: 'ignore',
  });
  let open = false;
  for (let elapsed = 0; elapsed < 30 && !open; elapsed += 1) {
    await sleep(500);
    open = await answers(port);
  }
  const alive = child.exitCode === null;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  await sleep(2500);
  rmSync(inspectorProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
  return { open, alive };
}

for (const [label, flag, extraEnv] of [
  ['--inspect', '--inspect', {}],
  ['--inspect-brk', '--inspect-brk', {}],
  ['--inspect-port', '--inspect-port', {}],
  ['NODE_OPTIONS=--inspect', null, { NODE_OPTIONS: '--inspect={port}' }],
]) {
  const inspected = await inspectorAnswers(flag, extraEnv);
  if (inspected.open) {
    console.error(`check-debug-port: FAILED: an inspector answered when the app was started with ${label}`);
    process.exit(1);
  }
  if (!inspected.alive) {
    console.error(`check-debug-port: FAILED: the app did not stay running when started with ${label}`);
    process.exit(1);
  }
  console.log(`check-debug-port: no inspector answers with ${label}`);
}
process.exit(0);
