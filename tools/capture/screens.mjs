// Reproducible README screenshots. Builds nothing: run `pnpm --filter @bonnie/desktop build` first.
//   node tools/capture/screens.mjs [outDir]            (default: docs/screenshots)
// The app runs on a throwaway profile filled with made-up data and browses pages served by this
// script, so no personal data and no third-party site ever appears in a picture.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const desktop = join(root, 'apps/desktop');
const requireDesktop = createRequire(join(desktop, 'package.json'));
const { chromium } = createRequire(join(root, 'tests/e2e/package.json'))('playwright-core');
const outDir = resolve(process.argv[2] ?? join(root, 'docs/screenshots'));
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ demo site
const palette = { notes: ['#f6f1e7', '#2f2a22', '#b4572a'], coffee: ['#1f2a2e', '#f3ede2', '#e0a458'], atlas: ['#eef4f1', '#17302a', '#2f7d62'] };
const shell = (key, title, body) => {
  const [bg, fg, accent] = palette[key];
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><style>
  body{margin:0;background:${bg};color:${fg};font:17px/1.6 Georgia,serif}
  header{padding:22px 48px;display:flex;gap:28px;align-items:baseline;border-bottom:1px solid ${fg}22;font-family:system-ui,sans-serif}
  header b{font-size:20px;letter-spacing:-.01em}header a{color:inherit;opacity:.7;text-decoration:none;font-size:14px}
  main{max-width:820px;margin:0 auto;padding:56px 48px}h1{font:700 46px/1.1 system-ui,sans-serif;letter-spacing:-.03em;margin:0 0 18px}
  .lead{font-size:21px;opacity:.85}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:36px}
  .card{border-radius:14px;padding:20px;background:${fg}0d;font-family:system-ui,sans-serif;font-size:14px}
  .card i{display:block;height:92px;border-radius:10px;margin-bottom:14px;background:linear-gradient(135deg,${accent},${accent}55)}
  .card b{display:block;font-size:16px;margin-bottom:4px}a.button{display:inline-block;margin-top:24px;padding:11px 20px;border-radius:999px;background:${accent};color:#fff;text-decoration:none;font:600 15px system-ui,sans-serif}
  </style><header><b>${title.split(' — ')[0]}</b><a href="/">Home</a><a href="#">Journal</a><a href="#">About</a></header><main>${body}</main>`;
};
const cards = (items) => `<div class="grid">${items.map(([t, d]) => `<div class="card"><i></i><b>${t}</b>${d}</div>`).join('')}</div>`;
const pages = {
  '/notes': shell('notes', 'Field Notes — Slow mornings by the estuary', `<article><h1>Slow mornings by the estuary</h1><p class="lead">A week of walking the tide line with a notebook and a thermos.</p>${'<p>The path leaves the village behind the old boat sheds and follows the water for most of an hour. By the second day the herons stopped caring that we were there.</p>'.repeat(5)}</article>`),
  '/coffee': shell('coffee', 'Harbor Coffee — Roasted on the quay', `<h1>Roasted on the quay, poured all day.</h1><p class="lead">Three single origins, one house blend, and a window on the boats.</p><a class="button" href="#">See this week’s beans</a>${cards([['Quay Blend', 'Chocolate, hazelnut, a long finish.'], ['Morning Tide', 'Bright and floral, best as filter.'], ['Night Ferry', 'Dark roast for espresso drinkers.']])}`),
  '/atlas': shell('atlas', 'Trail Atlas — Routes for a free afternoon', `<h1>Routes for a free afternoon</h1><p class="lead">Short loops with a view, sorted by how much climbing you feel like.</p>${cards([['Ridge Loop', '7 km · 310 m up · 2 h'], ['Mill Stream', '4 km · flat · 1 h'], ['Lighthouse Out-and-Back', '9 km · 120 m up · 2 h 30']])}`),
};
const site = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(pages[new URL(req.url, 'http://x').pathname] ?? pages['/coffee']);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const base = `http://localhost:${site.address().port}`;

// ------------------------------------------------------------- app runs
async function launch(userData, theme, extraEnv = {}) {
  const port = 9300 + Math.floor(Math.random() * 150);
  const child = spawn(requireDesktop('electron'), [desktop, `--remote-debugging-port=${port}`], {
    env: { ...process.env, BONNIE_USER_DATA: userData, BONNIE_OFFLINE: '1', BONNIE_OPAQUE: '1', BONNIE_FORCE_THEME: theme, ...extraEnv },
    stdio: 'ignore',
  });
  let browser = null;
  for (let i = 0; i < 120 && !browser; i++) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
    if (!browser) await sleep(250);
  }
  if (!browser) throw new Error('The app did not start.');
  const allPages = () => browser.contexts().flatMap((c) => c.pages());
  let ui;
  for (let i = 0; i < 80 && !ui; i++) {
    ui = allPages().find((p) => p.url().endsWith('/index.html'));
    if (!ui) await sleep(200);
  }
  for (let i = 0; i < 80; i++) {
    if (await ui.evaluate(() => Boolean(window.bonnie)).catch(() => false)) break;
    await sleep(200);
  }
  const cmd = (command, page = ui) => page.evaluate((c) => window.bonnie.cmd(c), command);
  const shot = async (name, index = 0) => {
    await sleep(900);
    const out = join(outDir, `${name}.png`);
    const result = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'window-shot.ps1'), '-ProcessId', String(child.pid), '-Out', out, '-Index', String(index)], { encoding: 'utf8' });
    console.log(result.trim());
  };
  const close = async () => {
    await browser.close().catch(() => {});
    child.kill();
    await sleep(2500);
  };
  return { child, browser, ui, cmd, shot, close, allPages };
}

async function bridge(app, page) {
  await app.cmd({ type: 'open-internal', page });
  for (let i = 0; i < 60; i++) {
    const found = app.allPages().find((p) => p.url().startsWith(`bonnie://${page}`));
    if (found && (await found.evaluate(() => Boolean(window.bonniePage)).catch(() => false))) return found;
    await sleep(200);
  }
  throw new Error(`The ${page} page did not open.`);
}

async function seed(app, theme) {
  // Visits and bookmarks made the same way a person would: by opening pages and pressing the star.
  const order = theme === 'light' ? ['/coffee', '/atlas', '/notes'] : ['/notes', '/atlas', '/coffee'];
  for (const [path, star] of order.map((p) => [p, true])) {
    await app.cmd({ type: 'navigate', input: `${base}${path}` });
    await sleep(900);
    if (star) await app.cmd({ type: 'bookmark-toggle' });
  }
  await app.cmd({ type: 'reading-add' });
}

async function scenes(theme) {
  const userData = mkdtempSync(join(tmpdir(), 'bonnie-screens-'));
  const platformPort = 4600 + Math.floor(Math.random() * 100);
  const app = await launch(userData, theme, { BONNIE_PLATFORM_PORT: String(platformPort) });
  try {
    await seed(app, theme);
    // 1. A page with a few tabs in the compact toolbar.
    await app.cmd({ type: 'tab-new', url: `${base}${theme === 'light' ? '/coffee' : '/notes'}`, background: true });
    await app.cmd({ type: 'tab-new', url: `${base}/atlas`, background: true });
    await app.shot(`browser-${theme}`);
    // 2. The start page.
    await app.cmd({ type: 'tab-new' });
    await sleep(700);
    await app.shot(`start-page-${theme}`);
    if (theme === 'light') {
      // 3. Sidebar with bookmarks next to a page.
      const state = await app.cmd({ type: 'ready' });
      await app.cmd({ type: 'tab-activate', id: state.tabs[0].id });
      await app.cmd({ type: 'settings-set', patch: { sidebarOpen: true, sidebarPanel: 'bookmarks' } });
      await app.shot('sidebar-light');
      await app.cmd({ type: 'settings-set', patch: { sidebarOpen: false, toolbarLayout: 'separate', showBookmarksBar: true } });
      await app.shot('separate-toolbar-light');
      await app.cmd({ type: 'settings-set', patch: { toolbarLayout: 'compact', showBookmarksBar: false } });
      // 4. Settings.
      await bridge(app, 'settings');
      await app.shot('settings-light');
    } else {
      // 5. An agent session in its own window, and the dashboard that lists it.
      const key = readFileSync(join(userData, 'platform', 'api-key'), 'utf8').trim();
      const api = (method, path, body) => fetch(`http://127.0.0.1:${platformPort}${path}`, { method, headers: { 'bonnie-api-key': key, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
      const created = await api('POST', '/v1/sessions', { browser: { driver: 'electron-tab' } });
      await api('POST', `/v1/sessions/${created.data.id}/goto`, { url: `${base}/coffee` });
      await sleep(1200);
      await app.shot('agent-session-dark', 0);
      await bridge(app, 'dashboard');
      await sleep(3000);
      await app.shot('agent-dashboard-dark', 1);
      await api('DELETE', `/v1/sessions/${created.data.id}`);
    }
  } finally {
    await app.close();
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      /* the OS may still hold a handle */
    }
  }
}

if (!existsSync(join(desktop, 'out/main/index.js'))) {
  console.error('Build the desktop app first: pnpm --filter @bonnie/desktop build');
  process.exit(1);
}
try {
  await scenes('light');
  await scenes('dark');
} finally {
  site.close();
}
