// The agent platform as embedded in the desktop app: local API, visible-window sessions, dashboard.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { launchApp, newProfileDir, removeDir, sleep, startSite, until } from './harness.mjs';

// The gateway and the tab driver each refuse in their own words.
const REFUSED = /not available|cannot be opened in a session|not allowed|must be inside/;

describe('embedded agent platform', () => {
  let app;
  let site;
  let userData;
  let base;
  let key;
  let sessionId;
  let created;
  /** A real file of the machine that no session may attach or drag into a page. */
  let keyFilePath;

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
    keyFilePath = keyFile;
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
        ['Page.navigate', { url: 'bon\tnie://passwords/' }],
        ['Page.navigate', { url: ' FILE:///C:/Windows/win.ini' }],
        ['Page.navigate', { url: 'chrome://gpu' }],
        ['Page.navigate', { url: 'view-source:https://example.com/' }],
        ['SystemInfo.getInfo', {}],
        ['IO.read', { handle: '1' }],
        ['Tracing.start', {}],
        ['Memory.getDOMCounters', {}],
        ['Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: userData }],
        ['Page.setDownloadBehavior', { behavior: 'allow', downloadPath: userData }],
        ['Network.loadNetworkResource', { url: `${site.url}/x`, options: { disableCache: true, includeCredentials: true } }],
        ['DOM.setFileInputFiles', { files: [keyFilePath], nodeId: 1 }],
        ['Input.dispatchDragEvent', { type: 'drop', x: 5, y: 5, data: { items: [], files: [keyFilePath], dragOperationsMask: 1 } }],
        ['Storage.getCookies', { browserContextId: 'other' }],
        ['Target.createTarget', { url: 'about:blank' }],
        ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, commands: ['paste'] }],
      ]) {
        const answer = await send(method, params, tab);
        assert.match(answer.error?.message ?? '', REFUSED, method);
      }
      // What page automation needs keeps working next to the refusals.
      for (const [method, params] of [
        ['Page.getFrameTree', {}],
        ['DOM.getDocument', { depth: 0 }],
        ['Network.getCookies', {}],
        ['Emulation.setEmulatedMedia', { media: 'screen' }],
        ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 }],
        ['Accessibility.getFullAXTree', {}],
        ['Browser.getVersion', {}],
        ['DOM.setFileInputFiles', { files: [], backendNodeId: 1 }],
        ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }],
        ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, commands: [] }],
        ['Input.insertText', { text: '' }],
      ]) {
        const answer = await send(method, params, tab);
        assert.doesNotMatch(answer.error?.message ?? '', REFUSED, method);
      }
      // On the browser endpoint a new page opens on allowed addresses only.
      for (const url of ['bonnie://settings/', 'file:///C:/Windows/win.ini', 'chrome://gpu', 'java\tscript:alert(1)']) {
        const answer = await send('Target.createTarget', { url });
        assert.match(answer.error?.message ?? '', REFUSED, url);
      }
      // The clipboard of the person stays out of reach: the key combinations that paste, copy
      // or cut are refused, and a client enters text with Input.insertText.
      await page.evaluate(() => {
        const field = document.createElement('textarea');
        field.id = 'clip';
        document.body.append(field);
        field.focus();
        window.clipboardEvents = 0;
        for (const type of ['paste', 'copy', 'cut']) field.addEventListener(type, () => (window.clipboardEvents += 1));
      });
      for (const [key, code, virtualKey, modifiers] of [
        ['v', 'KeyV', 86, 2],
        ['V', 'KeyV', 86, 10],
        ['v', 'KeyV', 86, 4],
        ['Insert', 'Insert', 45, 8],
        ['c', 'KeyC', 67, 2],
        ['x', 'KeyX', 88, 2],
        ['Insert', 'Insert', 45, 2],
        ['Delete', 'Delete', 46, 8],
      ]) {
        for (const type of ['rawKeyDown', 'keyDown', 'char', 'keyUp']) {
          const answer = await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: virtualKey, modifiers }, tab);
          assert.match(answer.error?.message ?? '', REFUSED, `${type} ${key} ${modifiers}`);
          assert.match(answer.error?.message ?? '', /Input\.insertText/, `${type} ${key} ${modifiers}`);
        }
      }
      await assert.rejects(page.keyboard.press('Control+v'), /insertText/);
      await page.keyboard.up('Control').catch(() => undefined);
      await sleep(400);
      assert.deepEqual(await page.evaluate(() => [document.getElementById('clip').value, window.clipboardEvents]), ['', 0]);
      // Typing and entering text keep working.
      await page.keyboard.type('ab');
      await page.keyboard.insertText(' pasted by the client');
      await page.keyboard.press('Control+a');
      assert.equal(await page.evaluate(() => document.getElementById('clip').value), 'ab pasted by the client');
      assert.equal(await page.evaluate(() => { const f = document.getElementById('clip'); return f.selectionEnd - f.selectionStart; }), 'ab pasted by the client'.length);
      await page.evaluate(() => document.getElementById('clip').remove());
      socket.close();
      // Keys a client sends to the page start nothing of the browser: no window, no tools, no browser page.
      const windowsBefore = app.pages().filter((p) => p.url().endsWith('/index.html')).length;
      const pagesBefore = app.pages().length;
      for (const chord of ['Control+n', 'Control+Shift+N', 'Control+t', 'F12', 'Control+Shift+I', 'Control+,', 'Control+h', 'Control+j']) await page.keyboard.press(chord);
      await sleep(1200);
      assert.equal(app.pages().filter((p) => p.url().endsWith('/index.html')).length, windowsBefore, 'no window was opened');
      assert.equal(app.pages().length, pagesBefore, 'no page or tool was opened');
      assert.equal(app.pages().some((p) => /^(bonnie|devtools):\/\/(settings|history|downloads|devtools)/.test(p.url())), false);
      // Even with a script in the page, the privileged bridge refuses an agent window.
      const bridge = await page.evaluate(() => (window.bonniePage ? window.bonniePage.call('platform.info').then(() => 'allowed', () => 'refused') : 'absent'));
      assert.notEqual(bridge, 'allowed');
    } finally {
      await browser.close();
    }
  });

  test('a download of the session lands with the session, marked, and not in the personal downloads', async () => {
    const browser = await chromium.connectOverCDP(created.json.data.cdp_url, { timeout: 15000 });
    try {
      const page = browser.contexts()[0].pages()[0];
      await page.goto(`${site.url}/agent-files`);
      await page.evaluate(() => {
        const link = document.createElement('a');
        link.href = '/download/agent-data.txt';
        link.id = 'get';
        link.textContent = 'download';
        link.style.cssText = 'position:fixed;left:10px;top:200px';
        document.body.append(link);
      });
      await page.click('#get');
    } finally {
      await browser.close();
    }
    const count = await until(async () => {
      const response = await fetch(`${base}/v1/sessions/${sessionId}/downloads`, { headers: { 'bonnie-api-key': key } });
      await response.arrayBuffer();
      return response.status === 200 && Number(response.headers.get('x-file-count')) >= 1 ? Number(response.headers.get('x-file-count')) : null;
    }, { label: 'download offered by the session' });
    assert.equal(count, 1);
    const saved = readdirSync(join(userData, 'platform'), { recursive: true }).map(String).find((entry) => entry.endsWith('agent-data.txt'));
    assert.ok(saved, 'the file is kept in the data of the platform');
    assert.equal(existsSync(join(userData, 'test-downloads', 'agent-data.txt')), false, 'nothing lands in the personal downloads folder');
    if (process.platform === 'win32') {
      // The mark is written when the download completes, just after the file shows up.
      // A download of a session is marked as coming from the internet without naming the site.
      const stream = await until(() => {
        try {
          const text = readFileSync(`${join(userData, 'platform', saved)}:Zone.Identifier`, 'utf8');
          return text.includes('about:internet') ? text : null;
        } catch {
          return null;
        }
      }, { label: 'origin mark on the session download' });
      assert.equal(stream, '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n');
    }
    await app.cmd({ type: 'open-internal', page: 'downloads' });
    const downloadsPage = await app.pageByUrl((url) => url.startsWith('bonnie://downloads'));
    await until(() => downloadsPage.evaluate(() => Boolean(window.bonniePage)), { label: 'page bridge' });
    assert.deepEqual(await downloadsPage.evaluate(() => window.bonniePage.call('downloads.list')), []);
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
