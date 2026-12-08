// Manual smoke run against public sites (needs network; not part of CI):
//   node smoke.mjs [--json out.json]
// Loads each site in a fresh profile, checks that a document rendered, and records timings.
import { writeFileSync } from 'node:fs';
import { launchApp, newProfileDir, removeDir, sleep, until } from './harness.mjs';

const SITES = [
  'https://www.wikipedia.org/',
  'https://github.com/',
  'https://www.youtube.com/',
  'https://www.google.com/',
  'https://duckduckgo.com/',
  'https://developer.mozilla.org/',
  'https://www.reddit.com/',
  'https://www.amazon.com/',
  'https://www.bbc.com/',
  'https://stackoverflow.com/',
  'https://www.openstreetmap.org/',
  'https://news.ycombinator.com/',
];

const userData = newProfileDir();
const started = Date.now();
const app = await launchApp({ userData, env: { BONNIE_OFFLINE: '0', BONNIE_PLATFORM: '0' } });
const coldStartMs = Date.now() - started;
const results = [];
try {
  for (const url of SITES) {
    const t0 = Date.now();
    let outcome = { url, ok: false, title: '', ms: 0, note: '' };
    try {
      await app.cmd({ type: 'navigate', input: url });
      const tab = await until(async () => {
        const active = await app.activeTab();
        return active && !active.loading && active.url.startsWith('http') && new URL(active.url).hostname.split('.').slice(-2)[0] === new URL(url).hostname.split('.').slice(-2)[0] ? active : null;
      }, { timeout: 45000, interval: 250, label: url });
      // Some sites show a short interstitial before the real document; give it time to settle.
      let text = -1;
      let settled = tab;
      for (let attempt = 0; attempt < 40 && text <= 50; attempt++) {
        if (attempt > 0) await sleep(500);
        settled = (await app.activeTab()) ?? settled;
        const page = app.pages().find((p) => p.url() === settled.url);
        text = page ? await page.evaluate(() => document.body?.innerText.length ?? 0).catch(() => -1) : -1;
      }
      outcome = { url, ok: text > 50, title: settled.title, ms: Date.now() - t0, note: `security=${settled.security} text=${text}` };
    } catch (error) {
      outcome = { url, ok: false, title: '', ms: Date.now() - t0, note: String(error.message ?? error).slice(0, 160) };
    }
    results.push(outcome);
    console.log(`${outcome.ok ? 'ok  ' : 'FAIL'} ${String(outcome.ms).padStart(6)} ms  ${url}  ${outcome.title.slice(0, 50)}  ${outcome.note}`);
    await sleep(300);
  }
} finally {
  await app.close();
  removeDir(userData);
}
const summary = { coldStartMs, passed: results.filter((r) => r.ok).length, total: results.length, results };
console.log(`cold start to usable chrome: ${coldStartMs} ms; ${summary.passed}/${summary.total} sites rendered`);
const out = process.argv.indexOf('--json');
if (out > 0 && process.argv[out + 1]) writeFileSync(process.argv[out + 1], JSON.stringify(summary, null, 2));
process.exit(summary.passed === summary.total ? 0 : 1);
