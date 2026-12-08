// Starts a browser session, drives it with Playwright over CDP and ends it.
//
//   BONNIE_API_KEY=... node session-playwright.ts [url]
import { Bonnie } from '@bonnie/sdk';
import { chromium } from 'playwright-core';

const target = process.argv[2] ?? 'https://example.com';
const bonnie = new Bonnie({ baseURL: process.env.BONNIE_API_URL });

const session = await bonnie.sessions.create({ browser: { headless: { active: true } } });
console.log(`Session ${session.id} started. Watch it at ${session.live_view_url}`);

try {
  // The CDP URL carries a session token, so the API key never leaves this process.
  const browser = await chromium.connectOverCDP(session.cdp_url);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());

  await page.goto(target);
  console.log(`Title: ${await page.title()}`);
  console.log(`Links on the page: ${await page.locator('a').count()}`);

  // Disconnects only; the session keeps running until it is ended below.
  await browser.close();
} finally {
  await bonnie.sessions.delete(session.id);
  console.log('Session ended.');
}
