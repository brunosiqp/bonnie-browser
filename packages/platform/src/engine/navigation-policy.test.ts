import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { PageDriver, StepError } from '../automation/page-driver.js';
import { AUTH, createHarness, waitFor, type FakeDriver } from '../testing/harness.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const urlsOf = (driver: FakeDriver, method: string): string[] => driver.sent(method).map((command) => String(command.params['url']));

describe('where the platform itself sends a session', () => {
  it('keeps the page driver of tasks and the agent on web addresses', async () => {
    const { platform, driver } = harness.open();
    const session = await platform.engine.create({});
    const pages = new PageDriver(session.controller);
    const refused = [
      'javascript:alert(1)',
      'chrome-extension://abcdefghijklmnop/popup.html',
      'blob:https://example.com/0b6c',
      'file:///C:/Windows/win.ini',
      'chrome://version',
      'about:version',
      'view-source:https://example.com/',
      'not a url',
    ];
    for (const url of refused) {
      const failure = await pages.goto(url, 500).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, url).toBeInstanceOf(StepError);
      expect((failure as StepError).code, url).toBe('navigation');
    }
    // Nothing of that reached the browser.
    expect(urlsOf(driver, 'Page.navigate')).toEqual([]);
    expect(urlsOf(driver, 'Target.createTarget')).toEqual([]);
  });

  it('does not create a session whose initial address is not a web address', async () => {
    const { platform, driver } = harness.open();
    for (const initial of ['file:///C:/Windows/win.ini', 'chrome://version', 'javascript:alert(1)', 'chrome-extension://abcdefghijklmnop/popup.html', 'about:version']) {
      const response = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: AUTH, payload: { session: { initial_url: initial } } });
      expect(response.statusCode, initial).toBe(400);
      const queued = await platform.app.inject({ method: 'POST', url: '/v1/sessions/async', headers: AUTH, payload: { session: { initial_url: initial } } });
      expect(queued.statusCode, initial).toBe(400);
    }
    expect(driver.launches).toHaveLength(0);

    // Should such an address ever reach a starting session, the controller refuses it there.
    const session = await platform.engine.create({});
    const page = session.controller.requireActivePage();
    for (const url of ['file:///C:/Windows/win.ini', 'chrome://version', 'javascript:alert(1)']) {
      await expect(session.controller.navigate(page, url, { partialOnTimeout: true }), url).rejects.toMatchObject({ status: 400 });
    }
    expect(urlsOf(driver, 'Page.navigate')).toEqual([]);

    // A web address is still loaded on start.
    const created = await platform.app.inject({ method: 'POST', url: '/v1/sessions', headers: AUTH, payload: { session: { initial_url: 'https://example.com/start' } } });
    expect(created.statusCode, created.body).toBe(200);
    expect(urlsOf(driver, 'Page.navigate')).toEqual(['https://example.com/start']);
  });
});

describe('pages that are already open', () => {
  const closed = (driver: FakeDriver): string[] => driver.sent('Target.closeTarget').map((command) => String(command.params['targetId']));
  const attached = (driver: FakeDriver): string[] => driver.sent('Target.attachToTarget').map((command) => String(command.params['targetId']));
  const page = (targetId: string, url: string, type = 'page'): Record<string, unknown> => ({ targetInfo: { targetId, type, url, title: '' } });

  it('closes a page that turns up on a local file or a page of the browser, however it got there', async () => {
    const { platform, driver } = harness.open();
    const session = await platform.engine.create({});
    expect(attached(driver)).toEqual(['page-1']);

    const offLimits = [
      'file:///C:/Windows/win.ini',
      'file:///etc/passwd',
      'chrome://settings/',
      'chrome://version',
      'devtools://devtools/bundled/inspector.html',
      'view-source:https://example.com/',
      'about:version',
      'edge://flags',
    ];
    offLimits.forEach((url, index) => driver.emit('Target.targetCreated', page(`new-${index}`, url), null));
    await waitFor(() => closed(driver).length === offLimits.length);
    expect(closed(driver).sort()).toEqual(offLimits.map((_url, index) => `new-${index}`).sort());
    // They were never attached to, and with another page open nothing had to be opened in their place.
    expect(attached(driver)).toEqual(['page-1']);
    expect(urlsOf(driver, 'Target.createTarget')).toEqual([]);

    // A page that was fine and then moved is closed as well; being the last one, a blank page takes its place.
    driver.emit('Target.targetInfoChanged', page('page-1', 'file:///C:/Users/'), null);
    await waitFor(() => closed(driver).includes('page-1'));
    expect(urlsOf(driver, 'Target.createTarget')).toEqual(['about:blank']);
    const order = driver.commands.map((command) => command.method).filter((method) => method === 'Target.createTarget' || method === 'Target.closeTarget');
    expect(order.slice(-2)).toEqual(['Target.createTarget', 'Target.closeTarget']);
    // The address it moved to was never recorded as where the session is.
    expect(session.controller.pages().map((entry) => entry.url)).not.toContain('file:///C:/Users/');
    expect(platform.engine.get(session.id)?.phase).toBe('ready');
  });

  it('replaces a tab opened by hand with a blank one', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create({});
    driver.emit('Target.targetCreated', page('ntp', 'chrome://newtab/'), null);
    await waitFor(() => closed(driver).includes('ntp'));
    expect(urlsOf(driver, 'Target.createTarget')).toEqual(['about:blank']);
  });

  it('leaves web pages, pages still loading, error pages and other kinds of target alone', async () => {
    const { platform, driver } = harness.open();
    await platform.engine.create({});
    const fine: Array<[string, string, string?]> = [
      ['a', 'https://example.com/'],
      ['b', 'http://127.0.0.1:8080/x'],
      ['c', 'about:blank'],
      ['d', ''],
      ['e', 'data:text/html,<p>x</p>'],
      ['f', 'blob:https://example.com/0b6c'],
      ['g', 'chrome-extension://abcdefghijklmnop/popup.html'],
      ['h', 'chrome-error://chromewebdata/'],
      ['i', 'chrome-extension://abcdefghijklmnop/worker.js', 'service_worker'],
      ['j', 'devtools://devtools/bundled/inspector.html', 'other'],
      ['k', 'chrome://gpu/', 'browser'],
    ];
    for (const [id, url, type] of fine) {
      driver.emit('Target.targetCreated', page(id, url, type), null);
      driver.emit('Target.targetInfoChanged', page(id, url, type), null);
    }
    await tick();
    expect(closed(driver)).toEqual([]);
    expect(urlsOf(driver, 'Target.createTarget')).toEqual([]);
  });
});
