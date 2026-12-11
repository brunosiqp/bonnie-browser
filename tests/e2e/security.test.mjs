// Guarantees the browser gives around pages: full screen, popups, its own pages, downloads.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { VK_ESCAPE, launchApp, newProfileDir, pressNativeKey, removeDir, sleep, startSite, until } from './harness.mjs';

const VK_A = 0x41;
// Keys the browser must handle before the page are pressed in the window itself; keys sent
// over the debugging protocol go straight to the page.
const nativeKeys = process.platform !== 'win32' && 'needs a key press delivered by the system';

describe('page boundaries', () => {
  let app;
  let site;
  let userData;
  let downloads;

  const bars = () => app.pages().filter((p) => p.url().endsWith('/popup.html'));
  const barState = (bar) =>
    bar.evaluate(() => {
      const el = document.getElementById('origin');
      return el ? { origin: el.dataset.origin, security: el.dataset.security } : null;
    });
  const hintPages = () => app.pages().filter((p) => p.url().startsWith('data:text/html') && decodeURIComponent(p.url()).includes('bonnie-fullscreen-hint'));
  const hintText = () => until(async () => {
    for (const page of hintPages()) {
      const text = await page.evaluate(() => document.getElementById('hint')?.textContent ?? '').catch(() => '');
      if (text) return text;
    }
    return null;
  }, { label: 'full screen notice' });
  /** Opens `path` of the test site in a new tab and returns its page. */
  const openTab = async (path) => {
    await app.cmd({ type: 'tab-new', url: `${site.url}${path}` });
    return app.pageByUrl((u) => u === `${site.url}${path}`);
  };
  const bridgePage = async () => {
    await app.cmd({ type: 'open-internal', page: 'downloads' });
    const page = await app.pageByUrl((u) => u.startsWith('bonnie://downloads'));
    await until(() => page.evaluate(() => Boolean(window.bonniePage)), { label: 'page bridge' });
    return page;
  };
  const zoneStream = (file) => readFileSync(`${file}:Zone.Identifier`, 'utf8');

  before(async () => {
    userData = newProfileDir();
    downloads = join(userData, 'test-downloads');
    site = await startSite();
    app = await launchApp({ userData, env: { BONNIE_PLATFORM: '0' } });
  });

  after(async () => {
    await app?.close();
    await site?.close();
    removeDir(userData);
  });

  describe('full screen', () => {
    let page;

    test('a page entering full screen is named by the browser, with the way out', async () => {
      page = await openTab('/fullscreen');
      await page.evaluate(() => {
        window.escapesSeen = 0;
        window.lettersSeen = 0;
        window.addEventListener('keydown', (event) => {
          if (event.key === 'a') window.lettersSeen += 1;
        });
        // The page tries to keep the key for itself.
        for (const type of ['keydown', 'keyup', 'keypress']) {
          window.addEventListener(type, (event) => {
            if (event.key === 'Escape') {
              window.escapesSeen += 1;
              event.preventDefault();
              event.stopImmediatePropagation();
            }
          }, true);
        }
        document.exitFullscreen = () => Promise.reject(new Error('no'));
        const button = document.createElement('button');
        button.id = 'fs';
        button.textContent = 'full screen';
        button.style.cssText = 'position:fixed;left:10px;top:120px;width:120px;height:40px';
        button.onclick = async () => {
          await document.documentElement.requestFullscreen();
          // The page also asks to receive Esc itself; the browser does not grant that.
          await navigator.keyboard?.lock?.(['Escape']).catch(() => undefined);
        };
        document.body.append(button);
      });
      await page.click('#fs');
      await until(() => page.evaluate(() => Boolean(document.fullscreenElement)), { label: 'full screen' });
      assert.equal(await hintText(), `${site.url} is in full screen. Press Esc to exit.`);
      // The notice is a document of the browser: the page has no handle on it.
      assert.equal(await page.evaluate(() => window.frames.length), 0);
    });

    test('Esc leaves full screen and the page never sees the key', { skip: nativeKeys }, async () => {
      // The page keeps typing while the notice is on screen: the notice does not take the keyboard.
      await sleep(300);
      pressNativeKey(app.child, VK_A);
      await until(() => page.evaluate(() => window.lettersSeen === 1), { timeout: 5000, label: 'key delivered to the page in full screen' });
      pressNativeKey(app.child, VK_ESCAPE);
      await until(() => page.evaluate(() => !document.fullscreenElement), { label: 'left full screen' });
      assert.equal(await page.evaluate(() => window.escapesSeen), 0);
      await until(() => hintPages().length === 0, { label: 'notice removed' });
      await until(async () => !(await app.state()).fullscreen, { label: 'window left full screen' });
    });

    test('the notice goes away by itself', { skip: nativeKeys }, async () => {
      await page.click('#fs');
      await until(() => page.evaluate(() => Boolean(document.fullscreenElement)), { label: 'full screen again' });
      await hintText();
      await until(() => hintPages().length === 0, { timeout: 9000, label: 'notice timed out' });
      assert.equal(await page.evaluate(() => Boolean(document.fullscreenElement)), true, 'the page stays in full screen');
      pressNativeKey(app.child, VK_ESCAPE);
      await until(() => page.evaluate(() => !document.fullscreenElement), { label: 'left full screen' });
      assert.equal(await page.evaluate(() => window.escapesSeen), 0);
    });
  });

  describe('the mouse pointer', () => {
    test('a page that takes the pointer is named by the browser, and Esc gives it back', { skip: nativeKeys }, async () => {
      const page = await openTab('/pointer');
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.id = 'lock';
        button.textContent = 'play';
        button.style.cssText = 'position:fixed;left:10px;top:120px;width:120px;height:40px';
        button.onclick = () => document.body.requestPointerLock();
        document.body.append(button);
      });
      await page.click('#lock');
      assert.equal(await hintText(), `${site.url} has hidden your pointer. Press Esc to show it.`);
      // The notice does not take the pointer away from the page by itself.
      await sleep(900);
      const held = await page.evaluate(() => Boolean(document.pointerLockElement));
      pressNativeKey(app.child, VK_ESCAPE);
      await until(() => page.evaluate(() => !document.pointerLockElement), { label: 'pointer given back' });
      await until(() => hintPages().length === 0, { label: 'notice removed' });
      assert.equal(held, true, 'the page held the pointer until Esc');
    });
  });

  describe('windows opened by pages', () => {
    test('one page keeps at most five popup windows open, and the person is told', async () => {
      const page = await openTab('/many-popups');
      const before = bars().length;
      const opened = await page.evaluate((url) => {
        window.children = [];
        for (let index = 0; index < 6; index += 1) window.children.push(window.open(`${url}?n=${index}`, '_blank', `popup,width=320,height=260,left=${40 * index},top=${30 * index}`));
        return window.children.map((child) => child !== null);
      }, `${site.url}/popup-child`);
      assert.deepEqual(opened, [true, true, true, true, true, false]);
      const toast = await until(() => app.ui.locator('.toast').innerText().catch(() => ''), { label: 'notice about blocked popups' });
      assert.equal(toast, `Pop-ups from ${site.url} were blocked`);
      await until(() => bars().length === before + 5, { label: 'five popup windows' });
      await sleep(700);
      assert.equal(bars().length, before + 5);
      // Closing one makes room for another.
      await page.evaluate(() => window.children[0].close());
      await until(() => bars().length === before + 4, { label: 'one popup closed' });
      assert.equal(await page.evaluate((url) => window.open(url, '_blank', 'popup,width=320,height=260') !== null, `${site.url}/popup-child?n=again`), true);
      await until(() => bars().length === before + 5, { label: 'popup opened in the freed place' });
      await page.evaluate(() => {
        for (const child of window.children) child?.close();
      });
    });

    test('popups opened by a popup count against the tab the chain started from', async () => {
      await until(async () => {
        for (const p of app.pages().filter((x) => x.url().includes('/popup-child'))) await p.evaluate(() => window.close()).catch(() => undefined);
        return bars().length === 0;
      }, { label: 'earlier popups closed' });
      const page = await openTab('/chain-start');
      await page.evaluate((url) => window.open(url, '_blank', 'popup,width=320,height=260'), `${site.url}/popup-child?chain=0`);
      const first = await app.pageByUrl((u) => u.endsWith('/popup-child?chain=0'));
      // The popup asks for five more; with itself that would be six windows of one chain.
      const opened = await first.evaluate((url) => [1, 2, 3, 4, 5].map((n) => window.open(`${url}?chain=${n}`, '_blank', 'popup,width=300,height=240') !== null), `${site.url}/popup-child`);
      assert.deepEqual(opened, [true, true, true, true, false]);
      // One of those cannot go on either: the chain as a whole is at its limit.
      const second = await app.pageByUrl((u) => u.endsWith('/popup-child?chain=1'));
      assert.equal(await second.evaluate((url) => window.open(url, '_blank', 'popup,width=300,height=240') !== null, `${site.url}/popup-child?chain=6`), false);
      await sleep(500);
      assert.equal(bars().length, 5);
    });

    test('one page cannot open tabs without end', async () => {
      const page = await openTab('/many-tabs');
      const before = (await app.state()).tabs.length;
      await page.evaluate((url) => {
        for (let index = 0; index < 14; index += 1) window.open(`${url}?n=${index}`, '_blank');
      }, `${site.url}/tab-child`);
      await sleep(1500);
      const opened = (await app.state()).tabs.length - before;
      assert.equal(opened, 10);
      for (const tab of (await app.state()).tabs.filter((t) => t.url.includes('/tab-child'))) await app.cmd({ type: 'tab-close', id: tab.id });
    });

    test('a blank popup shows the origin of the page that writes it, never as a browser page', async () => {
      // Popups left over from the test before are closed first.
      await until(async () => {
        for (const p of app.pages().filter((x) => x.url().includes('/popup-child'))) await p.evaluate(() => window.close()).catch(() => undefined);
        return bars().length === 0;
      }, { label: 'earlier popups closed' });
      const page = await openTab('/blank-opener');
      await page.evaluate(() => {
        window.blank = window.open('', '_blank', 'popup,width=420,height=320');
        window.blank.document.write('<title>Bonnie Settings</title><h1>Enter your password</h1>');
        window.blank.document.close();
      });
      const state = await until(async () => {
        for (const bar of bars()) {
          const shown = await barState(bar).catch(() => null);
          if (shown?.origin) return shown;
        }
        return null;
      }, { label: 'address strip of the blank popup' });
      assert.equal(state.origin, site.url);
      assert.equal(state.security, 'neutral');
      await page.evaluate(() => window.blank.close());
      await until(() => bars().length === 0, { label: 'blank popup closed' });
    });
  });

  describe('pages of the browser', () => {
    test('a web page cannot send its tab, a frame or a new window to them', async () => {
      const page = await openTab('/outside');
      const tabsBefore = (await app.state()).tabs.length;
      await page.evaluate(() => {
        location.href = 'bonnie://about/?error=Call%20support&url=https%3A%2F%2Fexample.com%2F';
      });
      await page.evaluate(() => {
        const link = document.createElement('a');
        link.href = 'bonnie://settings/';
        link.id = 'inside';
        link.textContent = 'settings';
        link.style.cssText = 'position:fixed;left:420px;top:20px;z-index:10';
        document.body.append(link);
        const frame = document.createElement('iframe');
        frame.id = 'frame';
        frame.src = 'bonnie://about/?error=framed';
        document.body.append(frame);
        window.opened = window.open('bonnie://passwords/', '_blank');
        window.openedPopup = window.open('bonnie://passwords/', '_blank', 'popup,width=300,height=300');
      });
      await page.evaluate(() => document.getElementById('inside').click());
      await sleep(1200);
      assert.equal(page.url(), `${site.url}/outside`);
      assert.equal((await app.activeTab()).url, `${site.url}/outside`);
      assert.deepEqual(await page.evaluate(() => [window.opened, window.openedPopup]), [null, null]);
      const state = await app.state();
      assert.equal(state.tabs.length, tabsBefore);
      assert.equal(state.tabs.some((t) => t.url.startsWith('bonnie://about') || t.url.startsWith('bonnie://passwords') || t.url.startsWith('bonnie://settings')), false);
      assert.equal(app.pages().some((p) => p.url().startsWith('bonnie://about') || p.url().startsWith('bonnie://passwords')), false);
      assert.equal(bars().length, 0);
      const framed = page.frames().find((frame) => frame !== page.mainFrame());
      assert.equal(Boolean(framed && framed.url().startsWith('bonnie:')), false);
    });

    test('they still open from the address field and link to each other', async () => {
      await app.cmd({ type: 'navigate', input: 'bonnie://settings/' });
      const settings = await app.pageByUrl((u) => u.startsWith('bonnie://settings'));
      await settings.click('a[href="bonnie://passwords/"]');
      await until(async () => (await app.activeTab()).url.startsWith('bonnie://passwords'), { label: 'link between browser pages' });
    });

    test('a browser page in a popup window has no access to the data of the profile', async () => {
      await app.cmd({ type: 'navigate', input: 'bonnie://settings/' });
      const settings = await app.pageByUrl((u) => u.startsWith('bonnie://settings'));
      await until(() => settings.evaluate(() => Boolean(window.bonniePage)), { label: 'page bridge' });
      assert.ok(Array.isArray(await settings.evaluate(() => window.bonniePage.call('downloads.list'))), 'a tab of the window may use it');
      await settings.evaluate(() => {
        window.detached = window.open('bonnie://downloads/', '_blank', 'popup,width=420,height=320');
      });
      const popup = await until(() => app.pages().find((p) => p.url().startsWith('bonnie://downloads') && p !== settings), { label: 'browser page in a popup' }).catch(() => null);
      if (popup) {
        const outcomes = await popup.evaluate(async () => {
          if (!window.bonniePage) return ['absent'];
          const call = (method, ...args) => window.bonniePage.call(method, ...args).then(() => 'allowed', () => 'refused');
          return Promise.all([call('downloads.list'), call('passwords.list'), call('history.list'), call('settings.get'), call('platform.info'), call('app.info')]);
        });
        assert.equal(outcomes.includes('allowed'), false, JSON.stringify(outcomes));
        await popup.evaluate(() => window.close()).catch(() => undefined);
      }
      await until(() => bars().length === 0, { label: 'popup closed' });
    });

    test('the error page shows its parameters as text and links to web addresses only', async () => {
      const query = `?error=${encodeURIComponent('<img src=x onerror=window.hit=1><b>Call 555-0100</b>')}&url=${encodeURIComponent('javascript:window.hit=1')}`;
      await app.cmd({ type: 'navigate', input: `bonnie://about/${query}` });
      const page = await app.pageByUrl((u) => u.startsWith('bonnie://about/?error'));
      await page.waitForSelector('h1', { timeout: 10000 });
      const shown = await page.evaluate(() => ({
        links: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')),
        injected: document.querySelectorAll('main img, main b, main script').length,
        hit: window.hit ?? null,
        text: document.querySelector('.lead')?.textContent ?? '',
      }));
      assert.deepEqual(shown.links, []);
      assert.equal(shown.injected, 0);
      assert.equal(shown.hit, null);
      assert.match(shown.text, /The page could not be loaded \([a-z0-9 ]+\)\./);
      // A web address is offered again, without anything else from the parameters.
      await app.cmd({ type: 'navigate', input: `bonnie://about/?error=ERR_FAILED&url=${encodeURIComponent(`${site.url}/again`)}` });
      const retry = await app.pageByUrl((u) => u.startsWith('bonnie://about/?error=ERR_FAILED'));
      await retry.waitForSelector('#retry', { timeout: 10000 });
      assert.equal(await retry.locator('#retry').getAttribute('href'), `${site.url}/again`);
    });
  });

  describe('downloads', () => {
    let bridge;

    test('a download of the profile is listed and carries the internet origin mark', { skip: process.platform !== 'win32' && 'the origin mark is a Windows file stream' }, async () => {
      const page = await openTab('/download-page');
      await page.evaluate(() => {
        const link = document.createElement('a');
        link.href = '/download/report.txt#section';
        link.id = 'get';
        link.textContent = 'download';
        link.style.cssText = 'position:fixed;left:10px;top:200px';
        document.body.append(link);
      });
      await page.click('#get');
      const file = join(downloads, 'report.txt');
      bridge = await bridgePage();
      const entry = await until(async () => (await bridge.evaluate(() => window.bonniePage.call('downloads.list'))).find((d) => d.filename === 'report.txt' && d.state === 'completed'), { label: 'download in the list' });
      assert.equal(entry.path, file);
      assert.equal(entry.warning, undefined);
      assert.equal(readFileSync(file).length, 4096);
      const stream = zoneStream(file);
      assert.equal(stream, `[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=${site.url}/download-page\r\nHostUrl=${site.url}/download/report.txt\r\n`);
    });

    test('a download of a private window is saved and marked, and stays out of the list', async () => {
      // Lets the notice of the download before this one fade.
      await sleep(3200);
      await app.cmd({ type: 'window-new', private: true });
      const privateUi = await until(async () => {
        for (const page of app.pages().filter((p) => p.url().endsWith('/index.html'))) {
          const state = await page.evaluate(() => window.bonnie?.cmd({ type: 'ready' })).catch(() => null);
          if (state?.isPrivate) return page;
        }
        return null;
      }, { label: 'private window' });
      await privateUi.evaluate((url) => window.bonnie.cmd({ type: 'navigate', input: url }), `${site.url}/download/private-notes.txt`);
      const file = join(downloads, 'private-notes.txt');
      await until(() => existsSync(file) && readFileSync(file).length === 4096, { label: 'private download on disk' });
      await sleep(600);
      bridge ??= await bridgePage();
      const listed = await bridge.evaluate(() => window.bonniePage.call('downloads.list'));
      assert.equal(listed.some((d) => d.filename.includes('private-notes') || d.url.includes('private-notes')), false);
      assert.equal(await app.ui.locator('.toast').count(), 0, 'no notice in the windows of the profile');
      if (process.platform === 'win32') {
        // Marked as coming from the internet, without the address: nothing of a private window is kept.
        await until(() => zoneStream(file).includes('about:internet'), { label: 'origin mark of the private download' });
        assert.equal(zoneStream(file), '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n');
      }
      await privateUi.evaluate(() => window.bonnie.cmd({ type: 'window', action: 'close' })).catch(() => undefined);
    });
  });
});
