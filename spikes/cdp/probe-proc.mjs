// Probes an isolated Chromium-family process (own user-data-dir) as the agent session driver.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';

const candidates = [
  process.env.BONNIE_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const report = {};
for (const exe of candidates.filter((p) => existsSync(p))) {
  const name = exe.split('/').pop();
  const dir = mkdtempSync(join(tmpdir(), 'bonnie-proc-'));
  const port = 9400 + Math.floor(Math.random() * 400);
  const t0 = Date.now();
  const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--headless=new', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  const r = (report[name] = {});
  const step = async (k, fn) => { try { r[k] = await fn(); } catch (e) { r[k] = 'FAIL: ' + String(e.message).split('\n')[0]; } };
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await new Promise((s) => setTimeout(s, 100)); } }
    r.startupMs = Date.now() - t0;
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    await step('pw.newContext+newPage', async () => { const c = await browser.newContext(); const p = await c.newPage(); await p.goto('data:text/html,<title>ok</title>'); const t = await p.title(); await c.close(); return t; });
    await step('pw.screencast', async () => {
      const p = await browser.contexts()[0].newPage();
      const s = await p.context().newCDPSession(p);
      let frames = 0; s.on('Page.screencastFrame', (f) => { frames++; s.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
      await s.send('Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 1 });
      await p.goto('data:text/html,<body><script>setInterval(()=>document.body.style.background="#"+Math.random().toString(16).slice(2,8),30)</script>');
      await new Promise((x) => setTimeout(x, 1500));
      await s.send('Page.stopScreencast'); return frames + ' frames/1.5s';
    });
    await browser.close().catch(() => {});
    const pb = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
    await step('pptr.newPage', async () => { const p = await pb.newPage(); await p.goto('data:text/html,<title>pp</title>'); const t = await p.title(); await p.close(); return t; });
    await pb.disconnect();
  } catch (e) { r.fatal = String(e.message).split('\n')[0]; } finally {
    child.kill(); await new Promise((s) => setTimeout(s, 800)); try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
console.log(JSON.stringify(report, null, 2));