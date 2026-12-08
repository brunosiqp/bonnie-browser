// Launches the built desktop app on a throwaway profile and saves a screenshot of every view.
// Usage: node shot.mjs <outDir> [--dark] [--keep] [url ...]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, '../../apps/desktop');
const require = createRequire(join(desktop, 'package.json'));
const electron = require('electron');
const args = process.argv.slice(2);
const isUrl = (a) => /^[a-z]{2,}:/i.test(a);
const outDir = resolve(args.find((a) => !a.startsWith('--') && !isUrl(a)) ?? 'shots');
const urls = args.filter(isUrl);
const port = 9500 + Math.floor(Math.random() * 300);
const userData = mkdtempSync(join(tmpdir(), 'bonnie-capture-'));
mkdirSync(outDir, { recursive: true });

const child = spawn(electron, [desktop, `--remote-debugging-port=${port}`, ...urls], {
  env: { ...process.env, BONNIE_USER_DATA: userData, BONNIE_FORCE_THEME: args.includes('--dark') ? 'dark' : 'light' },
  stdio: 'inherit',
});
try {
  let browser;
  for (let i = 0; i < 80 && !browser; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!browser) throw new Error('The app did not expose a debugging endpoint');
  await new Promise((r) => setTimeout(r, Number(process.env.CAPTURE_WAIT ?? 3500)));
  let index = 0;
  for (const page of browser.contexts().flatMap((c) => c.pages())) {
    const name = `${String(index++).padStart(2, '0')}-${new URL(page.url()).hostname || 'ui'}.png`;
    await page.screenshot({ path: join(outDir, name) }).catch((e) => console.error(name, e.message));
    console.log(name, page.url());
  }
  await browser.close().catch(() => {});
} finally {
  if (!args.includes('--keep')) {
    child.kill();
    await new Promise((r) => setTimeout(r, 1200));
    try { rmSync(userData, { recursive: true, force: true }); } catch {}
  }
}