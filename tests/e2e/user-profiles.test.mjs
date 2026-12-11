// User profiles: several in one app, each with its own data, and agent sessions that reach none.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { launchApp, newProfileDir, removeDir, sleep, startSite, until } from './harness.mjs';

const ID = /^u[0-9a-f]{12}$/;

/**
 * A hash of the content of files below a directory, by their path inside it: of every file,
 * or of the given ones only (files the running app holds open cannot be read).
 */
function fingerprint(root, only) {
  const paths =
    only ??
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length));
  const out = {};
  for (const path of paths) {
    const file = root + path;
    out[path] = existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'missing';
  }
  return out;
}

describe('a data directory of version 1.0 before its migration exists', () => {
  let app;
  const userData = newProfileDir();
  /** Made-up content in the places version 1.0 kept the personal data. */
  const legacy = {
    'profiles/default/browser.db': 'made-up database bytes, not a database',
    'profiles/default/vault.json': '{"made":"up"}',
    'profiles/default/vault.key': 'plain:bWFkZS11cC1rZXktbWFkZS11cC1rZXktbWFkZS11cC0=',
    'Partitions/profile-default/Network/Cookies': 'made-up cookie store',
    'Partitions/profile-default/Local Storage/leveldb/000003.log': 'made-up site storage',
    'extensions/made-up/manifest.json': '{"name":"made up"}',
    'profiles.json': JSON.stringify([{ id: 'default', name: 'Personal' }]),
    'ui-settings.json': JSON.stringify({ theme: 'dark', accent: '#e5484d', toolbarLayout: 'separate', searchEngine: 'google' }),
    'prefs.json': JSON.stringify({ blocking: false, httpsFirst: false }),
    'session.json': JSON.stringify({ windows: [{ tabs: [{ url: 'http://127.0.0.1:9/old-tab', title: 'Old tab', pinned: false, groupId: null }], groups: [], active: 0 }] }),
  };
  let before;

  after(async () => {
    await app?.close();
    removeDir(userData);
  });

  test('the app starts on a new user profile and leaves every old file as it was', async () => {
    for (const [path, content] of Object.entries(legacy)) {
      const file = join(userData, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    before = fingerprint(userData);
    assert.equal(Object.keys(before).length, Object.keys(legacy).length);

    app = await launchApp({ userData, env: { BONNIE_PLATFORM: '0', BONNIE_FORCE_THEME: '' } });
    const state = await app.state();
    assert.match(state.userProfile.id, ID);
    assert.equal(state.userProfile.needsReview, true);
    // Nothing of the old data is read as if it were the new user profile's.
    assert.deepEqual(state.tabs.map((t) => t.url), ['bonnie://newtab/']);
    assert.deepEqual([state.settings.accent, state.settings.toolbarLayout, state.settings.searchEngine, state.settings.theme], ['#0a84ff', 'compact', 'duckduckgo', 'system']);
    assert.deepEqual(await app.cmd({ type: 'favorites' }), []);
    assert.ok(existsSync(join(userData, 'UserProfiles', state.userProfile.id, 'browser.db')));

    // The session and the settings are written a moment after a change.
    await app.cmd({ type: 'settings-set', patch: { sidebarOpen: true } });
    await sleep(2200);
    const now = fingerprint(userData, Object.keys(before));
    for (const [file, hash] of Object.entries(before)) assert.equal(now[file], hash, `${file} was changed`);

    const log = readFileSync(join(userData, 'logs', 'bonnie.log'), 'utf8');
    const lines = log.split('\n').filter((line) => line.includes('legacy data'));
    assert.equal(lines.length, 1, log);
    assert.match(lines[0], /legacy data: migration pending: .*left untouched/);
  });

  test('a second start does the same and still changes nothing', async () => {
    const first = (await app.state()).userProfile.id;
    await app.close();
    app = await launchApp({ userData, env: { BONNIE_PLATFORM: '0' } });
    assert.equal((await app.state()).userProfile.id, first);
    const now = fingerprint(userData, Object.keys(before));
    for (const [file, hash] of Object.entries(before)) assert.equal(now[file], hash, `${file} was changed`);
  });
});

describe('user profiles', () => {
  let app;
  let site;
  let userData;
  let base;
  let key;
  let env;
  /** The user profile made on the first start, and the one added in the test. */
  let idA;
  let idB;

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

  /** The regular window of a user profile. */
  const windowOf = (id) =>
    until(async () => (await app.windows()).find((w) => w.state.userProfile?.id === id && !w.state.isPrivate), { label: `window of user profile ${id}` });

  /** Opens an address in a new tab of a window and gives the page; the address must be unique among the open pages. */
  const openIn = async (win, url) => {
    await win.cmd({ type: 'tab-new', url });
    const page = await app.pageByUrl((u) => u === url);
    await page.waitForLoadState('load');
    return page;
  };

  /** A page of the browser in a window, to call the bridge as that window. */
  const bridgeOf = async (win, tag) => {
    const page = await openIn(win, `bonnie://history/?w=${tag}`);
    await until(() => page.evaluate(() => Boolean(window.bonniePage)), { label: 'page bridge' });
    return { page, call: (method, ...args) => page.evaluate(([m, a]) => window.bonniePage.call(m, ...a), [method, args]) };
  };

  const refusal = (promise) => promise.then(() => 'accepted', (error) => String(error.message ?? error));

  /** What a page sees of the storage of its origin. */
  const storageSeen = (page) =>
    page.evaluate(async () => ({
      cookie: document.cookie,
      sent: (await (await fetch('/echo-cookie')).text()).split('; ').sort().join('; '),
      local: localStorage.getItem('who'),
      databases: (await indexedDB.databases()).map((d) => d.name),
    }));

  const writeStorage = (page, who) =>
    page.evaluate(async (value) => {
      document.cookie = `who=${value}; max-age=86400; path=/`;
      await fetch(`/set-cookie?name=server&value=${value}`);
      localStorage.setItem('who', value);
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('notes', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('items');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const transaction = request.result.transaction('items', 'readwrite');
          transaction.objectStore('items').put(value, 'who');
          transaction.oncomplete = () => {
            request.result.close();
            resolve();
          };
          transaction.onerror = () => reject(transaction.error);
        };
      });
    }, who);

  const readDatabase = (page) =>
    page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open('notes', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('items');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const get = request.result.transaction('items', 'readonly').objectStore('items').get('who');
            get.onsuccess = () => {
              request.result.close();
              resolve(get.result ?? null);
            };
            get.onerror = () => reject(get.error);
          };
        }),
    );

  const registry = () => JSON.parse(readFileSync(join(userData, 'user-profiles.json'), 'utf8'));

  before(async () => {
    userData = newProfileDir();
    site = await startSite();
    const port = 4960 + Math.floor(Math.random() * 30);
    base = `http://127.0.0.1:${port}`;
    env = { BONNIE_PLATFORM_PORT: String(port) };
    app = await launchApp({ userData, env });
    const keyFile = join(userData, 'platform', 'api-key');
    key = await until(() => (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : null), { label: 'API key file' });
    await until(() => fetch(`${base}/health`).then((r) => r.ok, () => false), { label: 'platform health' });
  });

  after(async () => {
    await app?.close();
    await site?.close();
    removeDir(userData);
  });

  test('a new data directory gets one user profile, in a folder named after its id', async () => {
    const state = await app.state();
    idA = state.userProfile.id;
    assert.match(idA, ID);
    assert.deepEqual(
      { displayName: state.userProfile.displayName, username: state.userProfile.username, needsReview: state.userProfile.needsReview },
      { displayName: 'Personal', username: 'personal', needsReview: true },
    );
    const stored = registry();
    assert.equal(stored.version, 1);
    assert.equal(stored.profiles.length, 1);
    assert.deepEqual(Object.keys(stored.profiles[0]).sort(), ['avatar', 'color', 'createdAt', 'displayName', 'id', 'needsReview', 'username']);
    assert.equal(stored.profiles[0].id, idA);
    assert.equal(stored.lastUsed, idA);
    assert.equal(stored.pickerOnStart, false);
    assert.equal(idA.includes('personal'), false, 'the id says nothing about the name');

    const folder = join(userData, 'UserProfiles', idA);
    await until(() => existsSync(join(folder, 'Session')), { label: 'session storage inside the folder' });
    for (const name of ['browser.db', 'vault.json', 'vault.key', 'Session']) assert.ok(existsSync(join(folder, name)), name);
    // Nothing is kept where version 1.0 kept the personal data.
    const top = readdirSync(userData);
    for (const name of ['profiles', 'Profiles', 'Partitions', 'profiles.json', 'ui-settings.json', 'prefs.json', 'session.json', 'extensions']) {
      assert.equal(top.includes(name), false, `${name} in the data directory`);
    }
  });

  test('user profiles are added and renamed in Settings, and usernames are checked', async () => {
    const win = await windowOf(idA);
    const settings = await openIn(win, 'bonnie://settings/');
    await settings.waitForSelector('#user-profiles', { timeout: 10000 });
    await settings.fill('#user-profile-name', 'Work');
    await settings.fill('#user-profile-username', 'work');
    await settings.click('#user-profile-add');
    await settings.waitForSelector('text=@work', { timeout: 10000 });
    const call = (method, ...args) => settings.evaluate(([m, a]) => window.bonniePage.call(m, ...a), [method, args]);

    let listed = await call('userProfiles.list');
    assert.deepEqual(listed.map((p) => [p.username, p.displayName, p.current]), [['personal', 'Personal', true], ['work', 'Work', false]]);
    idB = listed[1].id;
    assert.match(idB, ID);
    assert.notEqual(idB, idA);

    // Unique whatever the case, a fixed set of characters, and a name is required.
    assert.match(await refusal(call('userProfiles.create', { displayName: 'Other', username: 'WORK' })), /already has this username/);
    assert.match(await refusal(call('userProfiles.create', { displayName: 'Other', username: 'Personal' })), /already has this username/);
    for (const username of ['two words', 'a/b', '..\\x', 'x'.repeat(33)]) {
      assert.match(await refusal(call('userProfiles.create', { displayName: 'Other', username })), /letters, digits/, username);
    }
    assert.match(await refusal(call('userProfiles.create', { displayName: '   ' })), /Give the user profile a name/);
    assert.match(await refusal(call('userProfiles.update', 'u000000000000', { displayName: 'Nobody' })), /not found/);
    assert.match(await refusal(call('userProfiles.update', idB, { username: 'personal' })), /already has this username/);
    assert.match(await refusal(call('userProfiles.openWindow', '../../x')), /not found/);
    assert.equal(registry().profiles.length, 2);

    // A rename, through the page: the window shows the new name and the folder stays.
    const row = settings.locator(`[data-user-profile="${idA}"]`);
    await row.getByRole('button', { name: 'Rename' }).click();
    await row.getByLabel('Name', { exact: true }).fill('Bruno');
    await row.getByLabel('Username', { exact: true }).fill('bruno.s');
    await row.getByRole('button', { name: 'Save' }).click();
    await settings.waitForSelector('text=@bruno.s', { timeout: 10000 });
    const state = await until(async () => {
      const current = await win.cmd({ type: 'ready' });
      return current.userProfile.displayName === 'Bruno' ? current : null;
    }, { label: 'renamed in the window' });
    assert.deepEqual([state.userProfile.id, state.userProfile.username, state.userProfile.needsReview], [idA, 'bruno.s', false]);
    listed = await call('userProfiles.list');
    assert.deepEqual(listed.map((p) => p.id), [idA, idB]);
    assert.ok(existsSync(join(userData, 'UserProfiles', idA, 'browser.db')));
    assert.deepEqual(readdirSync(join(userData, 'UserProfiles')).sort(), [idA].sort(), 'a user profile that was never opened has no folder yet');
  });

  test('a second user profile opens in a window of the same app', async (t) => {
    const win = await windowOf(idA);
    const bridge = await bridgeOf(win, 'memory');
    const snapshot = () => bridge.call('diagnostics.snapshot');
    await sleep(1500);
    const before = await snapshot();
    const settings = await app.pageByUrl((u) => u === 'bonnie://settings/');
    // A page is clicked in the tab that is on screen.
    await win.cmd({ type: 'tab-activate', id: (await win.cmd({ type: 'ready' })).tabs.find((tab) => tab.url === 'bonnie://settings/').id });
    await settings.locator(`[data-user-profile="${idB}"]`).getByRole('button', { name: 'Open Window' }).click();
    const other = await windowOf(idB);
    assert.equal(other.state.userProfile.displayName, 'Work');
    assert.equal(other.state.tabs.length, 1);
    assert.equal(other.state.tabs[0].url, 'bonnie://newtab/');
    assert.equal(other.state.isPrivate, false);
    await until(() => existsSync(join(userData, 'UserProfiles', idB, 'browser.db')), { label: 'folder of the second user profile' });

    // One app: the same main process holds both windows.
    await sleep(3000);
    const after = await snapshot();
    assert.equal(after.processes.filter((p) => p.type === 'Browser').length, 1);
    assert.equal(after.totals.windows, before.totals.windows + 1);
    assert.equal(app.child.exitCode, null);
    const listed = await bridge.call('userProfiles.list');
    assert.deepEqual(listed.map((p) => [p.id, p.current, p.windows]), [[idA, true, 1], [idB, false, 1]]);
    t.diagnostic(`memory with one user profile open: ${before.totals.memoryMB} MB in ${before.totals.processes} processes; with a second one (one window, one tab): ${after.totals.memoryMB} MB in ${after.totals.processes} processes (+${after.totals.memoryMB - before.totals.memoryMB} MB)`);
  });

  describe('what one user profile keeps is not seen by another', () => {
    let a;
    let b;
    let bridgeA;
    let bridgeB;

    before(async () => {
      a = await windowOf(idA);
      b = await windowOf(idB);
      bridgeA = await bridgeOf(a, 'a');
      bridgeB = await bridgeOf(b, 'b');
    });

    test('cookies, localStorage and IndexedDB', async () => {
      const pageA = await openIn(a, `${site.url}/notes-a`);
      await writeStorage(pageA, 'profile-a');
      assert.deepEqual(await storageSeen(pageA), { cookie: 'who=profile-a', sent: 'server=profile-a; who=profile-a', local: 'profile-a', databases: ['notes'] });

      const pageB = await openIn(b, `${site.url}/notes-b`);
      assert.deepEqual(await storageSeen(pageB), { cookie: '', sent: '', local: null, databases: [] });
      await writeStorage(pageB, 'profile-b');
      assert.deepEqual(await storageSeen(pageB), { cookie: 'who=profile-b', sent: 'server=profile-b; who=profile-b', local: 'profile-b', databases: ['notes'] });
      assert.equal(await readDatabase(pageB), 'profile-b');

      // And the first one still has its own, untouched by the second.
      assert.deepEqual(await storageSeen(pageA), { cookie: 'who=profile-a', sent: 'server=profile-a; who=profile-a', local: 'profile-a', databases: ['notes'] });
      assert.equal(await readDatabase(pageA), 'profile-a');
    });

    test('history and bookmarks', async () => {
      const tab = (await a.cmd({ type: 'ready' })).tabs.find((t) => t.url === `${site.url}/notes-a`);
      await a.cmd({ type: 'tab-activate', id: tab.id });
      await a.cmd({ type: 'bookmark-toggle' });
      await until(async () => (await a.cmd({ type: 'ready' })).tabs.find((t) => t.id === tab.id).bookmarked, { label: 'bookmarked' });

      const historyA = await bridgeA.call('history.list', '', 100);
      const historyB = await bridgeB.call('history.list', '', 100);
      assert.ok(historyA.some((entry) => entry.url === `${site.url}/notes-a`));
      assert.equal(historyA.some((entry) => entry.url.includes('notes-b')), false);
      assert.ok(historyB.some((entry) => entry.url === `${site.url}/notes-b`));
      assert.equal(historyB.some((entry) => entry.url.includes('notes-a')), false);
      const suggestedInB = await b.cmd({ type: 'suggest', text: 'notes-a' });
      assert.equal(suggestedInB.some((s) => s.kind === 'history' || s.kind === 'bookmark' || s.kind === 'tab'), false, JSON.stringify(suggestedInB));

      assert.deepEqual((await a.cmd({ type: 'favorites' })).map((f) => f.url), [`${site.url}/notes-a`]);
      assert.deepEqual(await b.cmd({ type: 'favorites' }), []);
      const treeB = JSON.stringify(await bridgeB.call('bookmarks.tree'));
      assert.equal(treeB.includes('notes-a'), false);
      assert.equal((await bridgeB.call('newtab.data')).favorites.length, 0);
      assert.equal((await bridgeA.call('newtab.data')).favorites.length, 1);
    });

    test('saved passwords, in the list and in a sign-in form', async () => {
      await bridgeA.call('testing.savePassword', site.url, 'ana@example.com', 'secret-of-a');
      assert.deepEqual((await bridgeA.call('passwords.list')).map((p) => [p.origin, p.username]), [[site.url, 'ana@example.com']]);
      assert.deepEqual(await bridgeB.call('passwords.list'), []);
      const [entry] = await bridgeA.call('passwords.list');
      assert.equal(await bridgeA.call('passwords.reveal', entry.id), 'secret-of-a');
      // The id of an entry of one user profile opens nothing in another.
      assert.equal((await bridgeB.call('passwords.reveal', entry.id).catch(() => null)) ?? null, null);

      const loginA = await openIn(a, `${site.url}/login?w=a`);
      await until(() => loginA.inputValue('#pass').then((value) => value === 'secret-of-a'), { label: 'password filled in its own user profile' });
      assert.equal(await loginA.inputValue('#user'), 'ana@example.com');
      const loginB = await openIn(b, `${site.url}/login?w=b`);
      await sleep(1500);
      assert.equal(await loginB.inputValue('#pass'), '');
      assert.equal(await loginB.inputValue('#user'), '');
    });

    test('site permissions', async () => {
      await bridgeA.call('testing.setSitePermission', site.url, 'notifications', 'block');
      assert.equal(await bridgeA.call('testing.sitePermission', site.url, 'notifications'), 'block');
      assert.equal(await bridgeB.call('testing.sitePermission', site.url, 'notifications'), 'ask');
      const permission = (page) => page.evaluate(() => navigator.permissions.query({ name: 'notifications' }).then((status) => status.state));
      const pageA = await openIn(a, `${site.url}/permission-a`);
      const pageB = await openIn(b, `${site.url}/permission-b`);
      assert.equal(await permission(pageA), 'denied');
      assert.notEqual(await permission(pageB), 'denied');
    });

    test('the downloads list', async () => {
      await a.cmd({ type: 'tab-new', url: `${site.url}/download/report-of-a.txt` });
      const entry = await until(async () => (await bridgeA.call('downloads.list')).find((d) => d.filename === 'report-of-a.txt' && d.state === 'completed'), { label: 'download in the list' });
      assert.ok(existsSync(entry.path));
      // The tab that started the download is closed, so a restored window does not start it again.
      const tab = (await a.cmd({ type: 'ready' })).tabs.find((t) => t.url.endsWith('/download/report-of-a.txt'));
      if (tab) await a.cmd({ type: 'tab-close', id: tab.id });
      assert.deepEqual(await bridgeB.call('downloads.list'), []);
      // Acting on an entry of another user profile does nothing.
      assert.equal(await bridgeB.call('downloads.open', entry.id), 'missing');
      await bridgeB.call('downloads.remove', entry.id);
      await bridgeB.call('downloads.clear');
      assert.equal((await bridgeA.call('downloads.list')).length, 1);
    });

    test('settings and the look of the window', async () => {
      await a.cmd({ type: 'settings-set', patch: { accent: '#e5484d', toolbarLayout: 'separate', searchEngine: 'google' } });
      await bridgeA.call('settings.setFlag', 'httpsFirst', false);
      const stateA = await until(async () => {
        const state = await a.cmd({ type: 'ready' });
        return state.settings.accent === '#e5484d' ? state : null;
      }, { label: 'settings of the first user profile' });
      assert.equal(stateA.settings.toolbarLayout, 'separate');
      const stateB = await b.cmd({ type: 'ready' });
      assert.deepEqual([stateB.settings.accent, stateB.settings.toolbarLayout, stateB.settings.searchEngine], ['#0a84ff', 'compact', 'duckduckgo']);
      assert.equal((await bridgeA.call('settings.get')).httpsFirst, false);
      assert.equal((await bridgeB.call('settings.get')).httpsFirst, true);
      assert.equal(await a.ui.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()), '#e5484d');
      assert.equal(await b.ui.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()), '#0a84ff');
    });

    test('a private window belongs to its user profile and records nothing in it', async () => {
      await b.cmd({ type: 'window-new', private: true });
      const privateWindow = await until(async () => (await app.windows()).find((w) => w.state.isPrivate && w.state.agentSession === null), { label: 'private window' });
      assert.equal(privateWindow.state.userProfile.id, idB);
      const page = await openIn(privateWindow, `${site.url}/notes-private`);
      assert.deepEqual(await storageSeen(page), { cookie: '', sent: '', local: null, databases: [] });
      await sleep(400);
      assert.equal((await bridgeB.call('history.list', '', 100)).some((entry) => entry.url.includes('notes-private')), false);
      assert.equal((await bridgeA.call('history.list', '', 100)).some((entry) => entry.url.includes('notes-private')), false);
      await privateWindow.cmd({ type: 'window', action: 'close' }).catch(() => undefined);
      await until(async () => !(await app.windows()).some((w) => w.state.isPrivate), { label: 'private window closed' });
    });

    test('each one keeps its files in its own folder', async () => {
      for (const id of [idA, idB]) {
        const folder = join(userData, 'UserProfiles', id);
        for (const name of ['browser.db', 'vault.json', 'vault.key', 'Session']) assert.ok(existsSync(join(folder, name)), `${id}/${name}`);
        await until(() => existsSync(join(folder, 'session.json')), { label: `saved windows of ${id}` });
        await until(() => existsSync(join(folder, 'Session', 'Network', 'Cookies')), { label: `cookies of ${id}` });
      }
      assert.ok(existsSync(join(userData, 'UserProfiles', idA, 'ui-settings.json')));
      assert.ok(existsSync(join(userData, 'UserProfiles', idA, 'prefs.json')));
      assert.equal(existsSync(join(userData, 'Partitions')), false, 'no storage outside the folders of the user profiles');
      assert.deepEqual(readdirSync(join(userData, 'UserProfiles')).sort(), [idA, idB].sort());
    });
  });

  test('an agent session sees the data of no user profile and reaches no page of the browser', async () => {
    const created = await api('POST', '/v1/sessions', { browser: { driver: 'electron-tab' } });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const sessionId = created.json.data.id;
    const agentWindow = await until(async () => (await app.windows()).find((w) => w.state.agentSession === sessionId), { label: 'agent window' });
    assert.equal(agentWindow.state.userProfile, null);

    const browser = await chromium.connectOverCDP(created.json.data.cdp_url, { timeout: 15000 });
    try {
      const page = browser.contexts().flatMap((c) => c.pages())[0];
      assert.ok(page, 'the session page is visible to the client');
      // The same origin both user profiles filled with cookies and storage.
      await page.goto(`${site.url}/notes-agent`);
      assert.deepEqual(await storageSeen(page), { cookie: '', sent: '', local: null, databases: [] });
      await page.goto(`${site.url}/echo-cookie`);
      assert.equal(await page.evaluate(() => document.body.innerText), '');
      // No saved password is offered.
      await page.goto(`${site.url}/login?w=agent`);
      await sleep(1500);
      assert.equal(await page.inputValue('#pass'), '');
      // A permission blocked in a user profile is not a decision for the agent session.
      await page.goto(`${site.url}/permission-agent`);
      assert.notEqual(await page.evaluate(() => navigator.permissions.query({ name: 'notifications' }).then((status) => status.state)), 'denied');

      for (const url of ['bonnie://passwords/', 'bonnie://history/', 'bonnie://settings/', 'bonnie://downloads/', 'bonnie://newtab/']) {
        await page.goto(url, { timeout: 5000 }).catch(() => undefined);
        const reached = await page.evaluate(() => location.protocol === 'bonnie:' || typeof window.bonniePage !== 'undefined').catch(() => false);
        assert.equal(reached, false, url);
        assert.doesNotMatch(await page.content().catch(() => ''), /notes-a|notes-b|ana@example\.com|report-of-a/, url);
      }
      await page.goto(`${site.url}/notes-agent`);
    } finally {
      await browser.close();
    }

    // Nothing of the session reaches a user profile, and its window offers nothing of theirs.
    const offered = await agentWindow.cmd({ type: 'suggest', text: 'notes' });
    assert.equal(offered.some((s) => s.kind === 'history' || s.kind === 'bookmark'), false, JSON.stringify(offered));
    assert.deepEqual(await agentWindow.cmd({ type: 'favorites' }), []);
    for (const id of [idA, idB]) {
      const win = await windowOf(id);
      const suggestions = await win.cmd({ type: 'suggest', text: 'notes-agent' });
      assert.equal(suggestions.some((s) => s.kind === 'history'), false, id);
    }
    const ended = await api('DELETE', `/v1/sessions/${sessionId}`);
    assert.ok(ended.status === 200 || ended.status === 204, JSON.stringify(ended.json));
    await until(async () => !(await app.windows()).some((w) => w.state.agentSession), { label: 'agent window closed' });
  });

  test('both user profiles keep their data across a restart, still apart', async () => {
    // The windows are saved a moment after the last change.
    await sleep(2200);
    // Closed the way a person closes them, so the app quits by itself and writes everything out.
    const second = await windowOf(idB);
    await second.cmd({ type: 'window', action: 'close' }).catch(() => undefined);
    await until(async () => !(await app.windows()).some((w) => w.state.userProfile?.id === idB), { label: 'second user profile closed' });
    const first = await windowOf(idA);
    await first.cmd({ type: 'window', action: 'close' }).catch(() => undefined);
    await Promise.race([app.exited, sleep(20000)]);
    assert.notEqual(app.child.exitCode, null, 'the app quit after its last window closed');
    await app.close();

    // The username on the command line opens a window of that user profile next to the restored one.
    app = await launchApp({ userData, env, args: ['--profile=WORK'] });
    const a = await windowOf(idA);
    const b = await windowOf(idB);
    assert.ok(a.state.tabs.some((t) => t.url === `${site.url}/notes-a`), 'the windows of the first user profile are restored');
    assert.equal(a.state.userProfile.displayName, 'Bruno');
    assert.deepEqual(b.state.tabs.map((t) => t.url), ['bonnie://newtab/'], 'a user profile closed before the app quit starts fresh');
    assert.deepEqual([a.state.settings.accent, b.state.settings.accent], ['#e5484d', '#0a84ff']);

    const bridgeA = await bridgeOf(a, 'a2');
    const bridgeB = await bridgeOf(b, 'b2');
    const pageA = await openIn(a, `${site.url}/again-a`);
    const pageB = await openIn(b, `${site.url}/again-b`);
    assert.deepEqual(await storageSeen(pageA), { cookie: 'who=profile-a', sent: 'server=profile-a; who=profile-a', local: 'profile-a', databases: ['notes'] });
    assert.deepEqual(await storageSeen(pageB), { cookie: 'who=profile-b', sent: 'server=profile-b; who=profile-b', local: 'profile-b', databases: ['notes'] });
    assert.equal(await readDatabase(pageA), 'profile-a');
    assert.equal(await readDatabase(pageB), 'profile-b');

    const historyA = await bridgeA.call('history.list', '', 200);
    const historyB = await bridgeB.call('history.list', '', 200);
    assert.ok(historyA.some((entry) => entry.url === `${site.url}/notes-a`));
    assert.equal(historyA.some((entry) => /notes-b|again-b|notes-agent|notes-private/.test(entry.url)), false);
    assert.ok(historyB.some((entry) => entry.url === `${site.url}/notes-b`));
    assert.equal(historyB.some((entry) => /notes-a(?!gent)|again-a|notes-agent|notes-private/.test(entry.url)), false);

    assert.deepEqual((await a.cmd({ type: 'favorites' })).map((f) => f.url), [`${site.url}/notes-a`]);
    assert.deepEqual(await b.cmd({ type: 'favorites' }), []);

    const [entry] = await bridgeA.call('passwords.list');
    assert.deepEqual([entry.origin, entry.username], [site.url, 'ana@example.com']);
    assert.equal(await bridgeA.call('passwords.reveal', entry.id), 'secret-of-a', 'the vault of the user profile opens again');
    assert.equal(await bridgeA.call('passwords.vaultStatus'), null);
    assert.deepEqual(await bridgeB.call('passwords.list'), []);

    assert.equal(await bridgeA.call('testing.sitePermission', site.url, 'notifications'), 'block');
    assert.equal(await bridgeB.call('testing.sitePermission', site.url, 'notifications'), 'ask');

    assert.deepEqual((await bridgeA.call('downloads.list')).map((d) => [d.filename, d.state]), [['report-of-a.txt', 'completed']]);
    assert.deepEqual(await bridgeB.call('downloads.list'), []);

    assert.equal((await bridgeA.call('settings.get')).httpsFirst, false);
    assert.equal((await bridgeB.call('settings.get')).httpsFirst, true);
    assert.deepEqual(registry().profiles.map((p) => [p.id, p.username]), [[idA, 'bruno.s'], [idB, 'work']]);
  });
});
