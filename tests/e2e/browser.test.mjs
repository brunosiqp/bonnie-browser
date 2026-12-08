import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { launchApp, newProfileDir, removeDir, sleep, startSite, until } from './harness.mjs';

describe('daily browsing', () => {
  let app;
  let site;
  const userData = newProfileDir();

  before(async () => {
    site = await startSite();
    app = await launchApp({ userData });
  });

  after(async () => {
    await app?.close();
    await site?.close();
    removeDir(userData);
  });

  test('starts on the start page with a single tab', async () => {
    const state = await app.state();
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0].url, 'bonnie://newtab/');
    assert.equal(state.isPrivate, false);
    assert.ok(await app.ui.locator('.toolbar').isVisible());
  });

  test('navigates from the address field and records history', async () => {
    await app.cmd({ type: 'navigate', input: `${site.url}/one` });
    await until(async () => (await app.activeTab()).title === 'Page one', { label: 'title' });
    const tab = await app.activeTab();
    assert.equal(tab.security, 'local');
    const suggestions = await app.cmd({ type: 'suggest', text: 'Page one' });
    assert.ok(suggestions.some((s) => s.kind === 'history' || s.kind === 'tab'), JSON.stringify(suggestions));
  });

  test('web pages never receive the privileged bridge', async () => {
    const page = await app.pageByUrl((u) => u.startsWith(site.url));
    assert.equal(await page.evaluate(() => typeof window.bonniePage), 'undefined');
    assert.equal(await page.evaluate(() => typeof window.bonnie), 'undefined');
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  });

  test('opens, closes and reopens tabs', async () => {
    await app.cmd({ type: 'tab-new', url: `${site.url}/two` });
    await until(async () => (await app.state()).tabs.length === 2, { label: 'second tab' });
    await until(async () => (await app.activeTab()).title === 'Page two', { label: 'second title' });
    const second = await app.activeTab();
    await app.cmd({ type: 'tab-close', id: second.id });
    await until(async () => (await app.state()).tabs.length === 1, { label: 'closed' });
    assert.equal((await app.state()).closedTabs, 1);
    await app.cmd({ type: 'tab-reopen' });
    await until(async () => (await app.state()).tabs.some((t) => t.url === `${site.url}/two`), { label: 'reopened' });
  });

  test('links with target=_blank open in a new tab', async () => {
    const before = (await app.state()).tabs.length;
    const page = await app.pageByUrl((u) => u === `${site.url}/two`);
    await page.click('#blank');
    await until(async () => (await app.state()).tabs.length === before + 1, { label: 'popup tab' });
  });

  test('bookmarks the current page and lists it as a favorite', async () => {
    const first = (await app.state()).tabs.find((t) => t.url === `${site.url}/one`);
    await app.cmd({ type: 'tab-activate', id: first.id });
    await app.cmd({ type: 'bookmark-toggle' });
    await until(async () => (await app.activeTab()).bookmarked, { label: 'bookmarked' });
    const favorites = await app.cmd({ type: 'favorites' });
    assert.ok(favorites.some((f) => f.url === `${site.url}/one`));
  });

  test('pins, mutes and groups tabs', async () => {
    const tab = await app.activeTab();
    await app.cmd({ type: 'tab-pin', id: tab.id, pinned: true });
    await app.cmd({ type: 'tab-mute', id: tab.id, muted: true });
    const groupId = await app.cmd({ type: 'group-create', name: 'Work', color: '#7a4ff0', tabIds: [tab.id] });
    const state = await app.state();
    const updated = state.tabs.find((t) => t.id === tab.id);
    assert.equal(updated.pinned, true);
    assert.equal(updated.muted, true);
    assert.equal(updated.groupId, groupId);
    assert.equal(state.tabs[0].id, tab.id, 'pinned tabs move to the front');
    await app.cmd({ type: 'tab-pin', id: tab.id, pinned: false });
  });

  test('internal pages render through the bridge', async () => {
    await app.cmd({ type: 'open-internal', page: 'history' });
    const history = await app.pageByUrl((u) => u.startsWith('bonnie://history'));
    await history.waitForSelector('text=Page one', { timeout: 10000 });
    await app.cmd({ type: 'open-internal', page: 'settings' });
    const settings = await app.pageByUrl((u) => u.startsWith('bonnie://settings'));
    await settings.waitForSelector('text=Search engine', { timeout: 10000 });
    await app.cmd({ type: 'open-internal', page: 'bookmarks' });
    const bookmarks = await app.pageByUrl((u) => u.startsWith('bonnie://bookmarks'));
    await bookmarks.waitForSelector('text=Page one', { timeout: 10000 });
  });

  test('settings switch the layout and theme', async () => {
    await app.cmd({ type: 'settings-set', patch: { toolbarLayout: 'separate', theme: 'dark' } });
    await until(async () => (await app.state()).theme === 'dark', { label: 'dark theme' });
    assert.ok(await app.ui.locator('.toolbar.is-separate').isVisible());
    assert.equal(await app.ui.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await app.cmd({ type: 'settings-set', patch: { toolbarLayout: 'compact', theme: 'light' } });
    await until(async () => (await app.state()).theme === 'light', { label: 'light theme' });
  });

  test('reader view toggles on an article', async () => {
    await app.cmd({ type: 'tab-new', url: `${site.url}/article` });
    await until(async () => (await app.activeTab()).title === 'Field Notes', { label: 'article' });
    await app.cmd({ type: 'reader' });
    const page = await app.pageByUrl((u) => u.endsWith('/article'));
    assert.equal(await page.evaluate(() => Boolean(document.getElementById('bonnie-reader'))), true);
    await app.cmd({ type: 'reader' });
    assert.equal(await page.evaluate(() => Boolean(document.getElementById('bonnie-reader'))), false);
  });

  test('restores the session after a restart', async () => {
    const before = (await app.state()).tabs.map((t) => t.url).sort();
    await sleep(2200);
    await app.close();
    app = await launchApp({ userData });
    const restored = await until(async () => {
      const urls = (await app.state()).tabs.map((t) => t.url).sort();
      return urls.length === before.length ? urls : null;
    }, { label: 'restored tabs' });
    assert.deepEqual(restored, before);
  });

  test('private windows keep history out of the profile', async () => {
    await app.cmd({ type: 'window-new', private: true });
    const uis = await until(() => {
      const list = app.pages().filter((p) => p.url().endsWith('/index.html'));
      return list.length === 2 ? list : null;
    }, { label: 'private window' });
    let privateUi;
    for (const page of uis) {
      await until(() => page.evaluate(() => Boolean(window.bonnie)), { label: 'bridge' });
      if ((await page.evaluate(() => window.bonnie.cmd({ type: 'ready' }))).isPrivate) privateUi = page;
    }
    assert.ok(privateUi, 'a private window exists');
    await privateUi.evaluate((url) => window.bonnie.cmd({ type: 'navigate', input: url }), `${site.url}/secret-visit`);
    await until(async () => (await privateUi.evaluate(() => window.bonnie.cmd({ type: 'ready' }))).tabs[0].title === 'Page secret-visit', { label: 'private nav' });
    const suggestions = await app.cmd({ type: 'suggest', text: 'secret-visit' });
    assert.equal(suggestions.some((s) => s.kind === 'history'), false);
  });

  test('a second profile runs apart from the first one', async () => {
    await app.cmd({ type: 'open-internal', page: 'settings' });
    const settings = await app.pageByUrl((url) => url.startsWith('bonnie://settings'));
    await until(() => settings.evaluate(() => Boolean(window.bonniePage)), { label: 'page bridge' });
    const created = await settings.evaluate(() => window.bonniePage.call('profiles.create', 'Work'));
    assert.match(created.id, /^work-[0-9a-f]{6}$/);
    const other = await launchApp({ userData, args: [`--profile=${created.id}`] });
    try {
      const state = await other.state();
      assert.equal(state.profile.name, 'Work');
      assert.equal(state.tabs.length, 1);
      const suggestions = await other.cmd({ type: 'suggest', text: 'Page' });
      assert.equal(suggestions.some((s) => s.kind === 'history' || s.kind === 'bookmark'), false);
    } finally {
      await other.close();
    }
    const listed = await settings.evaluate(() => window.bonniePage.call('profiles.list'));
    assert.deepEqual(listed.map((p) => p.name), ['Personal', 'Work']);
    await settings.evaluate((id) => window.bonniePage.call('profiles.remove', id), created.id);
    assert.equal((await settings.evaluate(() => window.bonniePage.call('profiles.list'))).length, 1);
  });
});
