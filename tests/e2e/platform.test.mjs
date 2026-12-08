// The agent platform as embedded in the desktop app: local API, visible-window sessions, dashboard.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { launchApp, newProfileDir, removeDir, startSite, until } from './harness.mjs';

describe('embedded agent platform', () => {
  let app;
  let site;
  let userData;
  let base;
  let key;
  let sessionId;
  let created;

  const api = async (method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'bonnie-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: response.status, json };
  };

  before(async () => {
    userData = newProfileDir();
    site = await startSite();
    const port = 4800 + Math.floor(Math.random() * 150);
    base = `http://127.0.0.1:${port}`;
    app = await launchApp({ userData, env: { BONNIE_PLATFORM_PORT: String(port) } });
    const keyFile = join(userData, 'platform', 'api-key');
    key = await until(() => (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : null), { label: 'API key file' });
    await until(() => fetch(`${base}/health`).then((r) => r.ok, () => false), { label: 'platform health' });
  });

  after(async () => {
    await app?.close();
    await site?.close();
    removeDir(userData);
  });

  test('rejects requests without the API key', async () => {
    const response = await fetch(`${base}/v1/sessions`);
    assert.equal(response.status, 401);
  });

  test('rejects requests from a foreign web origin', async () => {
    const response = await fetch(`${base}/v1/sessions`, { headers: { 'bonnie-api-key': key, origin: 'https://evil.example' } });
    assert.equal(response.status, 403);
  });

  test('a visible-window session opens a separate agent window', async () => {
    created = await api('POST', '/v1/sessions', { browser: { driver: 'electron-tab' } });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    sessionId = created.json.data.id;
    const agentUi = await until(async () => {
      for (const page of app.pages().filter((p) => p.url().endsWith('/index.html'))) {
        const state = await page.evaluate(() => window.bonnie?.cmd({ type: 'ready' })).catch(() => null);
        if (state?.agentSession === sessionId) return state;
      }
      return null;
    }, { label: 'agent window' });
    assert.equal(agentUi.isPrivate, true);
  });

  test('the session navigates, lists pages and takes screenshots', async () => {
    const moved = await api('POST', `/v1/sessions/${sessionId}/goto`, { url: `${site.url}/agent` });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    const pages = await api('GET', `/v1/sessions/${sessionId}/pages`);
    assert.equal(pages.json.data.items[0].title, 'Page agent');
    const shot = await fetch(`${base}/v1/sessions/${sessionId}/screenshot`, { headers: { 'bonnie-api-key': key } });
    assert.equal(shot.status, 200);
    assert.ok((await shot.arrayBuffer()).byteLength > 1000);
  });

  test('agent browsing stays out of the personal history', async () => {
    const suggestions = await app.cmd({ type: 'suggest', text: 'agent' });
    assert.equal(suggestions.some((s) => s.kind === 'history'), false);
  });

  test('an external automation client can drive the session over the gateway', async () => {
    const browser = await chromium.connectOverCDP(created.json.data.cdp_url, { timeout: 15000 });
    try {
      const page = browser.contexts().flatMap((c) => c.pages())[0];
      assert.ok(page, 'the session page is visible to the client');
      await page.goto(`${site.url}/driven`);
      assert.equal(await page.title(), 'Page driven');
      assert.equal(await page.locator('#h').innerText(), 'Hello /driven');
    } finally {
      await browser.close();
    }
  });

  test('an agent session cannot reach the browser pages, local files or other targets', async () => {
    const browser = await chromium.connectOverCDP(created.json.data.cdp_url, { timeout: 15000 });
    try {
      const context = browser.contexts()[0];
      const page = context.pages()[0];
      for (const url of ['bonnie://passwords/', 'bonnie://dashboard/', 'file:///C:/Windows/win.ini']) {
        await page.goto(url, { timeout: 5000 }).catch(() => undefined);
        assert.equal(await page.evaluate(() => typeof window.bonniePage?.call === 'function' && location.protocol === 'bonnie:').catch(() => false), false, url);
        assert.doesNotMatch(await page.content().catch(() => ''), /\[fonts\]|Passwords/i, url);
      }
      // A tab opened on an internal address lands on a blank page instead.
      await page.goto(`${site.url}/driven`);
      // Raw protocol client: commands sent through a tab session are filtered.
      const socket = new WebSocket(created.json.data.cdp_url);
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      const waiting = new Map();
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id && waiting.has(message.id)) waiting.get(message.id)(message);
      };
      let next = 0;
      const send = (method, params = {}, sessionId) =>
        new Promise((resolve) => {
          const id = ++next;
          waiting.set(id, resolve);
          socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        });
      const targets = await send('Target.getTargets');
      const targetId = targets.result.targetInfos[0].targetId;
      const attached = await send('Target.attachToTarget', { targetId, flatten: true });
      const tab = attached.result.sessionId;
      assert.ok(tab, 'attached to the tab');
      assert.ok((await send('Runtime.evaluate', { expression: '1 + 1' }, tab)).result, 'ordinary commands still work');
      for (const [method, params] of [
        ['Target.getTargets', {}],
        ['Target.attachToTarget', { targetId: 'x', flatten: true }],
        ['Page.navigate', { url: 'bonnie://passwords/' }],
        ['SystemInfo.getInfo', {}],
      ]) {
        const answer = await send(method, params, tab);
        assert.match(answer.error?.message ?? '', /not available/, method);
      }
      socket.close();
      // Even with a script in the page, the privileged bridge refuses an agent window.
      const bridge = await page.evaluate(() => (window.bonniePage ? window.bonniePage.call('platform.info').then(() => 'allowed', () => 'refused') : 'absent'));
      assert.notEqual(bridge, 'allowed');
    } finally {
      await browser.close();
    }
  });

  test('the code sandbox runs on the app runtime and stays closed', async () => {
    const ran = await api('POST', `/v1/tools/execute-code?sessionId=${created.json.data.id}`, { code: 'return { sum: 1 + 2, page: typeof page };' });
    assert.equal(ran.json.data.status, 'completed', JSON.stringify(ran.json));
    assert.equal(ran.json.data.result.sum, 3);
    const escape = await api('POST', '/v1/tools/execute-code', { code: 'return typeof process + typeof require;' });
    assert.equal(escape.json.data.result, 'undefinedundefined', JSON.stringify(escape.json));
  });

  test('the dashboard lists the running session', async () => {
    await app.cmd({ type: 'open-internal', page: 'dashboard' });
    const page = await app.pageByUrl((url) => url.startsWith('bonnie://dashboard'));
    await until(() => page.locator('h1').innerText().then((t) => t === 'Agent Platform'), { label: 'dashboard heading' });
    await until(() => page.locator('table code').first().innerText().then((t) => t === sessionId.slice(0, 8)), { label: 'session row' });
  });

  test('ending the session closes its window', async () => {
    const ended = await api('DELETE', `/v1/sessions/${sessionId}`);
    assert.equal(ended.status, 200);
    await until(() => app.pages().filter((p) => p.url().endsWith('/index.html')).length === 1, { label: 'agent window closed' });
  });
});
