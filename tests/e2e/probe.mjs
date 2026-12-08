// Diagnostic helper: node probe.mjs <url> [seconds] — prints the tab state over time.
import { launchApp, newProfileDir, removeDir, sleep } from './harness.mjs';

const url = process.argv[2];
const seconds = Number(process.argv[3] ?? 12);
const userData = newProfileDir();
const app = await launchApp({ userData, env: { BONNIE_OFFLINE: '0', BONNIE_PLATFORM: '0' } });
try {
  await app.cmd({ type: 'navigate', input: url });
  for (let i = 0; i < seconds; i++) {
    await sleep(1000);
    const tab = await app.activeTab();
    const page = app.pages().find((p) => p.url() === tab.url);
    const text = page ? await page.evaluate(() => document.body?.innerText.slice(0, 80).replace(/\s+/g, ' ') ?? '').catch((e) => `eval: ${e.message.slice(0, 60)}`) : '(no page)';
    console.log(`${i + 1}s loading=${tab.loading} url=${tab.url.slice(0, 70)} title=${tab.title.slice(0, 40)} | ${text}`);
  }
} finally {
  await app.close();
  removeDir(userData);
}
