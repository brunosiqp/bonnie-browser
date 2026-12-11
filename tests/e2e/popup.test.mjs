// Popup windows opened by pages: each one carries a read-only address strip the page cannot remove.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { launchApp, newProfileDir, removeDir, sleep, startSite, until } from './harness.mjs';

const BAR_HEIGHT = 34;
const HOSTILE_FEATURES = 'popup,toolbar=no,location=no,menubar=no,status=no,titlebar=no,frame=false,kiosk=yes,fullscreen=yes,transparent=yes,alwaysOnTop=yes,width=50,height=50,left=-5000';

describe('popup windows', () => {
  let app;
  let site;
  let userData;
  let base;
  let key;
  /** Same server reached under another host name: a different origin. */
  let otherOrigin;

  const bars = () => app.pages().filter((p) => p.url().endsWith('/popup.html'));
  const barState = (bar) =>
    bar.evaluate(() => {
      const el = document.getElementById('origin');
      return el ? { origin: el.dataset.origin, security: el.dataset.security, text: el.textContent, height: window.innerHeight, width: window.innerWidth } : null;
    });
  const barShowing = (origin) =>
    until(async () => {
      for (const bar of bars()) {
        const state = await barState(bar).catch(() => null);
        if (state?.origin === origin) return { bar, state };
      }
      return null;
    }, { label: `address strip showing ${origin}` });
  const geometry = (page) =>
    page.evaluate(() => ({
      x: window.screenX,
      y: window.screenY,
      width: window.outerWidth,
      height: window.outerHeight,
      innerHeight: window.innerHeight,
      screen: { x: screen.availLeft, y: screen.availTop, width: screen.availWidth, height: screen.availHeight },
    }));
  const assertReadable = (g, label) => {
    assert.ok(g.width >= 300 && g.height >= 200, `${label}: window keeps a readable size (${JSON.stringify(g)})`);
    assert.ok(g.x >= g.screen.x && g.y >= g.screen.y, `${label}: window starts on screen (${JSON.stringify(g)})`);
    assert.ok(g.x + g.width <= g.screen.x + g.screen.width && g.y + g.height <= g.screen.y + g.screen.height, `${label}: window ends on screen (${JSON.stringify(g)})`);
  };
  const api = async (method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'bonnie-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };

  before(async () => {
    userData = newProfileDir();
    site = await startSite();
    otherOrigin = site.url.replace('127.0.0.1', 'localhost');
    const port = 4960 + Math.floor(Math.random() * 30);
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

  describe('from a personal tab', () => {
    let opener;
    let popup;
    let bar;

    test('a popup opens in a window with an address strip showing its origin', async () => {
      await app.cmd({ type: 'navigate', input: `${site.url}/opener` });
      opener = await app.pageByUrl((u) => u === `${site.url}/opener`);
      const tabs = (await app.state()).tabs.length;
      const opened = await opener.evaluate(
        ([url, features]) => {
          window.child = window.open(url, '_blank', features);
          return window.child !== null;
        },
        [`${site.url}/popup`, HOSTILE_FEATURES],
      );
      assert.equal(opened, true);
      const shown = await barShowing(site.url);
      bar = shown.bar;
      assert.equal(shown.state.security, 'local');
      assert.equal(shown.state.text, site.url);
      assert.equal(bars().length, 1);
      assert.equal((await app.state()).tabs.length, tabs, 'a popup is not a tab');
      popup = await app.pageByUrl((u) => u === `${site.url}/popup`);
    });

    test('feature strings cannot hide the strip, shrink the window or push it off screen', async () => {
      const state = await barState(bar);
      assert.equal(state.height, BAR_HEIGHT);
      assert.ok(state.width >= 280, `strip is wide enough to read (${state.width})`);
      const g = await geometry(popup);
      assertReadable(g, 'after window.open');
      assert.ok(g.innerHeight <= g.height - BAR_HEIGHT, 'the page area leaves room for the strip');
      assert.equal(await popup.evaluate(() => Boolean(document.fullscreenElement)), false);
    });

    test('window.opener keeps working in both directions', async () => {
      assert.equal(await popup.evaluate(() => window.opener !== null && window.opener.location.pathname), '/opener');
      await until(() => opener.evaluate(() => window.child.document.title === 'Page popup'), { label: 'opener reads the popup' });
      await popup.evaluate(() => window.opener.postMessage('hello', location.origin));
    });

    test('the page in a popup gets no privileged bridge and cannot reach the strip', async () => {
      assert.equal(await popup.evaluate(() => typeof window.bonniePage), 'undefined');
      assert.equal(await popup.evaluate(() => typeof window.bonniePopupBar), 'undefined');
      assert.equal(await popup.evaluate(() => typeof window.bonnie), 'undefined');
      assert.equal(await popup.evaluate(() => typeof window.require), 'undefined');
      assert.equal(await popup.evaluate(() => window.parent === window && window.frames.length), 0);
      // The strip itself is a sandboxed internal page that can only listen.
      assert.deepEqual(await bar.evaluate(() => [typeof window.require, typeof window.bonnie, Object.keys(window.bonniePopupBar)]), ['undefined', 'undefined', ['onState']]);
    });

    test('window.resizeTo and window.moveTo are clamped', async () => {
      await popup.evaluate(() => {
        window.resizeTo(10, 10);
        window.moveTo(-9000, -9000);
      });
      await sleep(500);
      assertReadable(await geometry(popup), 'after resizeTo/moveTo to a hidden spot');
      await popup.evaluate(() => {
        window.moveTo(90000, 90000);
        window.resizeBy(-5000, -5000);
      });
      await sleep(500);
      assertReadable(await geometry(popup), 'after moveTo beyond the screen');
      assert.equal((await barState(bar)).height, BAR_HEIGHT);
      // A reasonable request is honoured.
      await popup.evaluate(() => {
        window.moveTo(screen.availLeft + 60, screen.availTop + 60);
        window.resizeTo(640, 480);
      });
      const moved = await until(async () => {
        const g = await geometry(popup);
        return g.width === 640 && g.height === 480 ? g : null;
      }, { label: 'window resized by the page' });
      assert.deepEqual([moved.x - moved.screen.x, moved.y - moved.screen.y], [60, 60]);
    });

    test('the strip follows a navigation to another origin', async () => {
      await popup.evaluate((url) => {
        location.href = url;
      }, `${otherOrigin}/elsewhere`);
      const shown = await barShowing(otherOrigin);
      assert.equal(shown.state.text, otherOrigin);
      assert.equal(bars().length, 1);
      popup = await app.pageByUrl((u) => u === `${otherOrigin}/elsewhere`);
      // Same-document navigations keep the origin on display.
      await popup.evaluate(() => history.pushState({}, '', '/pushed#https://bank.example'));
      assert.equal((await barState(bar)).origin, otherOrigin);
    });

    test('a long host name is cut on the left', async () => {
      const host = `${'accounts.bank.example.'.repeat(6)}localhost`;
      const port = new URL(site.url).port;
      await popup.evaluate((url) => {
        location.href = url;
      }, `http://${host}:${port}/long`);
      const shown = await barShowing(`http://${host}:${port}`);
      await until(async () => (await barState(shown.bar)).text.includes('…'), { label: 'shortened host' });
      const { text } = await barState(shown.bar);
      assert.ok(text.startsWith('http://…'), text);
      assert.ok(text.endsWith(`.localhost:${port}`), text);
      popup = await app.pageByUrl((u) => u.endsWith('/long'));
    });

    test('HTML full screen keeps the strip', async () => {
      await popup.evaluate(() => {
        const button = document.createElement('button');
        button.id = 'fs';
        button.textContent = 'full screen';
        button.style.cssText = 'position:fixed;left:10px;top:10px;width:120px;height:40px';
        button.onclick = () => document.documentElement.requestFullscreen();
        document.body.append(button);
      });
      await popup.click('#fs');
      await until(() => popup.evaluate(() => Boolean(document.fullscreenElement)), { label: 'full screen' });
      await until(async () => {
        const g = await geometry(popup);
        return g.width >= g.screen.width && g.height >= g.screen.height;
      }, { label: 'window covers the screen' });
      const state = await barState(bar);
      assert.equal(state.height, BAR_HEIGHT);
      const sizes = await popup.evaluate(() => ({ inner: window.innerHeight, screen: screen.height }));
      assert.ok(sizes.inner <= sizes.screen - BAR_HEIGHT, `the page does not cover the strip (${JSON.stringify(sizes)})`);
      await popup.evaluate(() => document.exitFullscreen());
      await until(() => popup.evaluate(() => !document.fullscreenElement), { label: 'left full screen' });
    });

    test('a popup opened by a popup gets a strip of its own', async () => {
      await popup.evaluate((url) => {
        window.grandchild = window.open(url, '_blank', 'popup,location=no,width=420,height=320');
      }, `${site.url}/nested`);
      await until(() => bars().length === 2, { label: 'second strip' });
      const shown = await barShowing(site.url);
      assert.equal(shown.state.height, BAR_HEIGHT);
      const nested = await app.pageByUrl((u) => u === `${site.url}/nested`);
      assert.equal(await nested.evaluate(() => window.opener !== null), true);
      await nested.evaluate(() => window.close()).catch(() => undefined);
      await until(() => bars().length === 1, { label: 'nested popup closed' });
    });

    test('window.close closes the whole window', async () => {
      await popup.evaluate(() => window.close()).catch(() => undefined);
      await until(() => bars().length === 0, { label: 'popup closed' });
    });
  });

  describe('from an agent session tab', () => {
    let created;
    let sessionId;

    test('a popup of an agent tab gets the strip and stays a drivable target', async () => {
      created = await api('POST', '/v1/sessions', { browser: { driver: 'electron-tab' } });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      sessionId = created.json.data.id;
      const moved = await api('POST', `/v1/sessions/${sessionId}/goto`, { url: `${site.url}/agent` });
      assert.equal(moved.status, 200, JSON.stringify(moved.json));
      const browser = await chromium.connectOverCDP(created.json.data.cdp_url, { timeout: 15000 });
      try {
        const context = browser.contexts()[0];
        const page = context.pages()[0];
        await page.evaluate(
          ([url, features]) => {
            window.child = window.open(url, '_blank', features);
          },
          [`${otherOrigin}/agent-popup`, HOSTILE_FEATURES],
        );
        const shown = await barShowing(otherOrigin);
        assert.equal(shown.state.height, BAR_HEIGHT);
        // The popup is listed next to the tab and can be driven like one.
        const listed = await until(async () => {
          const pages = await api('GET', `/v1/sessions/${sessionId}/pages`);
          return pages.json.data.items.some((item) => item.title === 'Page agent-popup') ? pages.json.data.items : null;
        }, { label: 'popup listed as a session page' });
        assert.equal(listed.length, 2);
        const popup = await until(() => context.pages().find((p) => p.url() === `${otherOrigin}/agent-popup`), { label: 'popup target' });
        assert.equal(await popup.locator('#h').innerText(), 'Hello /agent-popup');
        assert.equal(await popup.evaluate(() => window.opener !== null), true);
        assertReadable(await geometry(popup), 'agent popup');
        // No new capability: no bridge, and the protocol filter of tab sessions applies.
        assert.equal(await popup.evaluate(() => typeof window.bonniePage), 'undefined');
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
        const send = (method, params = {}, session) =>
          new Promise((resolve) => {
            const id = ++next;
            waiting.set(id, resolve);
            socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
          });
        const targets = await send('Target.getTargets');
        const target = targets.result.targetInfos.find((info) => info.url === `${otherOrigin}/agent-popup`);
        assert.ok(target, JSON.stringify(targets.result.targetInfos));
        const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        const popupSession = attached.result.sessionId;
        assert.equal((await send('Runtime.evaluate', { expression: 'location.pathname', returnByValue: true }, popupSession)).result.result.value, '/agent-popup');
        for (const [method, params] of [
          ['Target.getTargets', {}],
          ['Page.navigate', { url: 'bonnie://passwords/' }],
          ['SystemInfo.getInfo', {}],
        ]) {
          const answer = await send(method, params, popupSession);
          assert.match(answer.error?.message ?? '', /not available|cannot be opened in a session|not allowed|must be inside/, method);
        }
        socket.close();
        await popup.goto(`${site.url}/agent-popup-moved`);
        await barShowing(site.url);
        // Browser pages stay out of reach as popups too.
        const tabs = listed.length;
        await page.evaluate(() => window.open('bonnie://passwords/', '_blank', 'popup,width=300,height=300'));
        await until(async () => (await api('GET', `/v1/sessions/${sessionId}/pages`)).json.data.items.length === tabs + 1, { label: 'blocked popup opened as a blank tab' });
        const pages = await api('GET', `/v1/sessions/${sessionId}/pages`);
        assert.equal(pages.json.data.items.some((item) => String(item.url).startsWith('bonnie:')), false, JSON.stringify(pages.json.data.items));
        assert.equal(bars().length, 1);
      } finally {
        await browser.close();
      }
    });

    test('ending the session closes its popups', async () => {
      const ended = await api('DELETE', `/v1/sessions/${sessionId}`);
      assert.equal(ended.status, 200);
      await until(() => bars().length === 0, { label: 'agent popup closed' });
    });
  });
});
