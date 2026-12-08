// Probes Playwright and Puppeteer against the Electron host and prints a JSON report.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';

const require = createRequire(import.meta.url);
const electron = require('electron');
const port = '9333';
const report = {};
const child = spawn(electron, ['cdp/host.cjs'], { env: { ...process.env, SPIKE_PORT: port }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((res, rej) => {
  child.stdout.on('data', (d) => String(d).includes('READY') && res());
  setTimeout(() => rej(new Error('host timeout')), 30000);
});
const step = async (name, fn) => {
  try { report[name] = { ok: true, value: await fn() }; } catch (e) { report[name] = { ok: false, error: String(e.message).split('\n')[0] }; }
};
try {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  report.version = { browser: version.Browser, protocol: version['Protocol-Version'] };
  let browser;
  await step('playwright.connectOverCDP', async () => { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); return browser.contexts().length; });
  if (browser) {
    const page = browser.contexts()[0]?.pages()[0];
    await step('playwright.existingPage', async () => page.title());
    await step('playwright.fillAndRead', async () => { await page.fill('#i', 'abc'); return page.inputValue('#i'); });
    await step('playwright.screenshot', async () => (await page.screenshot()).length);
    await step('playwright.goto', async () => { await page.goto('data:text/html,<title>two</title>'); return page.title(); });
    await step('playwright.newPage', async () => { const p = await browser.contexts()[0].newPage(); await p.close(); return true; });
    await step('playwright.newContext', async () => { const c = await browser.newContext(); await c.close(); return true; });
    await browser.close().catch(() => {});
  }
  let pb;
  await step('puppeteer.connect', async () => { pb = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); return (await pb.pages()).length; });
  if (pb) {
    await step('puppeteer.evaluate', async () => { const [p] = await pb.pages(); return p.evaluate(() => document.title); });
    await step('puppeteer.newPage', async () => { const p = await pb.newPage(); await p.close(); return true; });
    await step('puppeteer.createContext', async () => { const c = await pb.createBrowserContext(); await c.close(); return true; });
    await pb.disconnect();
  }
} finally {
  child.kill();
}
console.log(JSON.stringify(report, null, 2));