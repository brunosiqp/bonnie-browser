// Launches the built desktop app on a throwaway profile and exposes helpers to drive it.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
export const desktopDir = resolve(here, '../../apps/desktop');
const require = createRequire(join(desktopDir, 'package.json'));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, { timeout = 15000, interval = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

export function newProfileDir() {
  return mkdtempSync(join(tmpdir(), 'bonnie-e2e-'));
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    /* the OS may still hold a handle; the temp directory is cleaned up later */
  }
}

/**
 * Presses a key in the windows of the app the way the keyboard delivers it, so the browser
 * handles it before any page does. Keys sent over the debugging protocol go straight to the
 * page and skip that step. Windows only.
 */
export function pressNativeKey(child, virtualKey) {
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  execFileSync(
    join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'native-key.ps1'), '-ProcessId', String(child.pid), '-VirtualKey', String(virtualKey)],
    { stdio: 'ignore', windowsHide: true },
  );
}
export const VK_ESCAPE = 0x1b;

/** Starts the app. Returns helpers bound to the browser chrome page. */
export async function launchApp({ userData, args = [], env = {} } = {}) {
  const port = 9700 + Math.floor(Math.random() * 250);
  const child = spawn(require('electron'), [desktopDir, `--remote-debugging-port=${port}`, ...args], {
    // Downloads of a test run never land in the folder of the person. The interface is in
    // English whatever the language of the machine, so tests may match its texts; a test of
    // the translations passes its own BONNIE_LANG (empty to follow the setting).
    env: {
      ...process.env,
      BONNIE_USER_DATA: userData,
      BONNIE_DOWNLOADS_DIR: join(userData, 'test-downloads'),
      BONNIE_OFFLINE: '1',
      BONNIE_FORCE_THEME: 'light',
      BONNIE_LANG: 'en-US',
      ...env,
    },
    stdio: 'ignore',
  });
  const exited = new Promise((r) => child.once('exit', r));
  const browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null), { timeout: 30000, label: 'debugging endpoint' });
  const pages = () => browser.contexts().flatMap((c) => c.pages());
  const ui = await until(() => pages().find((p) => p.url().endsWith('/index.html')), { label: 'browser chrome' });
  await until(() => ui.evaluate(() => Boolean(window.bonnie)), { label: 'chrome bridge' });
  const cmd = (command) => ui.evaluate((c) => window.bonnie.cmd(c), command);
  const state = () => cmd({ type: 'ready' });
  const activeTab = async () => {
    const s = await state();
    return s.tabs.find((t) => t.id === s.activeTabId);
  };
  const pageByUrl = (predicate) => until(() => pages().find((p) => predicate(p.url())), { label: 'page' });
  /** Every browser window that is open: the page of its chrome and the state it reports. */
  const windows = async () => {
    const list = [];
    for (const page of pages().filter((p) => p.url().endsWith('/index.html'))) {
      const windowState = await page.evaluate(() => window.bonnie?.cmd({ type: 'ready' })).catch(() => null);
      if (windowState) list.push({ ui: page, state: windowState, cmd: (command) => page.evaluate((c) => window.bonnie.cmd(c), command) });
    }
    return list;
  };
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await Promise.race([exited, sleep(5000)]);
    // Helper processes release the single-instance lock a moment after the main process exits.
    await sleep(1500);
  };
  return { browser, ui, cmd, state, activeTab, pages, pageByUrl, windows, close, child, exited, port };
}

/** Tiny static site used as the navigation target. */
export async function startSite() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/download/')) {
      // A file offered as an attachment, for the download tests.
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-disposition', `attachment; filename="${url.pathname.slice('/download/'.length).replace(/[^\w.-]/g, '_')}"`);
      res.end(Buffer.alloc(4096, 65));
      return;
    }
    if (url.pathname === '/echo-cookie') {
      // What the browser sent as cookies, for tests that tell sessions apart.
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(req.headers.cookie ?? '');
      return;
    }
    if (url.pathname === '/set-cookie') {
      // A cookie set by the server that scripts of the page cannot read.
      res.setHeader('set-cookie', `${url.searchParams.get('name') ?? 'server'}=${url.searchParams.get('value') ?? '1'}; Max-Age=86400; Path=/; HttpOnly`);
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (url.pathname === '/login') {
      res.end('<title>Sign in</title><form method="post" action="/done"><input name="user" type="email" id="user"><input name="pass" type="password" id="pass"><button id="go">Sign in</button></form>');
    } else if (url.pathname === '/article') {
      res.end(`<title>Field Notes</title><nav>menu</nav><article><h2>Notes</h2>${'<p>The quick brown fox jumps over the lazy dog near the river bank.</p>'.repeat(12)}</article>`);
    } else {
      res.end(`<title>Page ${url.pathname.slice(1) || 'home'}</title><h1 id="h">Hello ${url.pathname}</h1><a id="next" href="/two">two</a><a id="blank" target="_blank" href="/popup">popup</a>`);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}