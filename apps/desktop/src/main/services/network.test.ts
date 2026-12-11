import { describe, expect, test, vi } from 'vitest';
import type { RequestEvent } from './request-dispatcher';

vi.mock('electron', () => ({ net: {} }));
vi.mock('@ghostery/adblocker-electron', () => ({ ElectronBlocker: {}, fromElectronDetails: (details: unknown) => details }));

const { NetworkGuard } = await import('./network');

type Listener = (details: unknown, callback: (response: unknown) => void) => void;

/** A session whose request interception records the single listener of each event. */
function fakeSession() {
  const listeners = new Map<string, Listener>();
  const filters = new Map<string, unknown>();
  const events: RequestEvent[] = ['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived', 'onSendHeaders', 'onResponseStarted', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'];
  const webRequest: Record<string, unknown> = {};
  for (const event of events) {
    webRequest[event] = (first: unknown, second?: unknown) => {
      const listener = (typeof first === 'function' || first === null ? first : second) as Listener | null;
      if (listener === null) listeners.delete(event);
      else listeners.set(event, listener);
      filters.set(event, typeof first === 'function' || first === null ? null : first);
    };
  }
  return {
    session: { webRequest } as never,
    listeners,
    filters,
    request(details: Record<string, unknown>): unknown {
      let answer: unknown = 'no answer';
      listeners.get('onBeforeRequest')!(details, (response) => (answer = response));
      return answer;
    },
  };
}

function guard(overrides: { blocking?: boolean; httpsFirst?: boolean } = {}) {
  const blocked: Array<[string, string]> = [];
  const instance = new NetworkGuard({
    cacheDir: 'unused',
    blockingEnabled: () => overrides.blocking ?? true,
    httpsFirstEnabled: () => overrides.httpsFirst ?? true,
    onBlocked: (requestHost, pageHost) => blocked.push([requestHost, pageHost]),
    log: () => undefined,
  });
  return { instance, blocked };
}

/** Gives the guard a filter engine without reading or fetching lists. */
function withEngine(instance: InstanceType<typeof NetworkGuard>, match: (details: { url: string }) => { match: boolean; redirect?: { dataUrl: string } }): void {
  (instance as unknown as { blocker: unknown }).blocker = { match };
}

describe('network guard on the request dispatcher', () => {
  test('listens only to web requests, and only before the request', () => {
    const fake = fakeSession();
    guard().instance.attach(fake.session);
    expect([...fake.listeners.keys()]).toEqual(['onBeforeRequest']);
    expect(fake.filters.get('onBeforeRequest')).toEqual({ urls: ['http://*/*', 'https://*/*'] });
  });

  test('attaching twice to a session leaves one pair of handlers', () => {
    const fake = fakeSession();
    const { instance, blocked } = guard();
    withEngine(instance, () => ({ match: true }));
    instance.attach(fake.session);
    instance.attach(fake.session);
    expect(fake.request({ url: 'https://ads.test/a.js', resourceType: 'script', referrer: 'https://page.test/' })).toEqual({ cancel: true });
    expect(blocked).toEqual([['ads.test', 'page.test']]);
  });

  test('a top-level navigation over HTTP is upgraded and remembered', () => {
    const fake = fakeSession();
    const { instance } = guard();
    instance.attach(fake.session);
    expect(fake.request({ url: 'http://example.com/path?q=1', resourceType: 'mainFrame' })).toEqual({ redirectURL: 'https://example.com/path?q=1' });
    expect(instance.wasUpgraded('https://example.com/path?q=1')).toBe('http://example.com/path?q=1');
    expect(instance.wasUpgraded('https://other.test/')).toBeNull();
  });

  test('local hosts, allowed hosts, HTTPS and a switched-off preference are left alone', () => {
    const fake = fakeSession();
    const { instance } = guard();
    instance.attach(fake.session);
    expect(fake.request({ url: 'http://localhost:3000/', resourceType: 'mainFrame' })).toEqual({});
    expect(fake.request({ url: 'http://192.168.0.10/', resourceType: 'mainFrame' })).toEqual({});
    expect(fake.request({ url: 'https://example.com/', resourceType: 'mainFrame' })).toEqual({});
    instance.allowInsecure('http://plain.test/');
    expect(fake.request({ url: 'http://plain.test/page', resourceType: 'mainFrame' })).toEqual({});

    const off = fakeSession();
    guard({ httpsFirst: false }).instance.attach(off.session);
    expect(off.request({ url: 'http://example.com/', resourceType: 'mainFrame' })).toEqual({});
  });

  test('sessions attached with a scope of their own share nothing but the filter engine', () => {
    const { instance, blocked } = guard();
    withEngine(instance, (details) => ({ match: details.url.includes('tracker') }));
    const counted: Record<string, string[]> = { a: [], b: [] };
    const scopeA = instance.createScope({ blockingEnabled: () => true, httpsFirstEnabled: () => true, onBlocked: (host) => counted['a']!.push(host) });
    const scopeB = instance.createScope({ blockingEnabled: () => false, httpsFirstEnabled: () => false, onBlocked: (host) => counted['b']!.push(host) });
    const a = fakeSession();
    const b = fakeSession();
    instance.attach(a.session, scopeA);
    instance.attach(b.session, scopeB);

    // Each scope follows its own preferences and counts for itself.
    expect(a.request({ url: 'https://tracker.test/p.gif', resourceType: 'image' })).toEqual({ cancel: true });
    expect(b.request({ url: 'https://tracker.test/p.gif', resourceType: 'image' })).toEqual({});
    expect(counted).toEqual({ a: ['tracker.test'], b: [] });
    expect(blocked).toEqual([]);

    // A host upgraded in one scope is not remembered in another, nor by the guard itself.
    expect(a.request({ url: 'http://example.com/', resourceType: 'mainFrame' })).toEqual({ redirectURL: 'https://example.com/' });
    expect(b.request({ url: 'http://example.com/', resourceType: 'mainFrame' })).toEqual({});
    expect(scopeA.wasUpgraded('https://example.com/')).toBe('http://example.com/');
    expect(scopeB.wasUpgraded('https://example.com/')).toBeNull();
    expect(instance.wasUpgraded('https://example.com/')).toBeNull();

    // Plain HTTP allowed by the person in one scope stays refused in another.
    const c = fakeSession();
    const scopeC = instance.createScope({ blockingEnabled: () => true, httpsFirstEnabled: () => true, onBlocked: () => undefined });
    instance.attach(c.session, scopeC);
    scopeA.allowInsecure('http://plain.example.org/');
    expect(a.request({ url: 'http://plain.example.org/', resourceType: 'mainFrame' })).toEqual({});
    expect(c.request({ url: 'http://plain.example.org/', resourceType: 'mainFrame' })).toEqual({ redirectURL: 'https://plain.example.org/' });
  });

  test('a subresource over HTTP is not upgraded', () => {
    const fake = fakeSession();
    guard().instance.attach(fake.session);
    expect(fake.request({ url: 'http://example.com/a.png', resourceType: 'image' })).toEqual({});
  });

  test('a matching subresource is cancelled and counted against the page', () => {
    const fake = fakeSession();
    const { instance, blocked } = guard();
    withEngine(instance, (details) => ({ match: details.url.includes('tracker') }));
    instance.attach(fake.session);
    expect(fake.request({ url: 'https://tracker.test/p.gif', resourceType: 'image', referrer: 'https://news.test/story' })).toEqual({ cancel: true });
    expect(fake.request({ url: 'https://tracker.test/p.gif', resourceType: 'image', referrer: '', frame: { top: { url: 'https://top.test/' } } })).toEqual({ cancel: true });
    expect(fake.request({ url: 'https://tracker.test/p.gif', resourceType: 'image', referrer: '' })).toEqual({ cancel: true });
    expect(fake.request({ url: 'https://cdn.test/app.js', resourceType: 'script', referrer: 'https://news.test/story' })).toEqual({});
    expect(blocked).toEqual([
      ['tracker.test', 'news.test'],
      ['tracker.test', 'top.test'],
      ['tracker.test', ''],
    ]);
  });

  test('a filter redirect replaces the resource without counting a block', () => {
    const fake = fakeSession();
    const { instance, blocked } = guard();
    withEngine(instance, () => ({ match: true, redirect: { dataUrl: 'data:text/javascript;base64,' } }));
    instance.attach(fake.session);
    expect(fake.request({ url: 'https://ads.test/a.js', resourceType: 'script' })).toEqual({ redirectURL: 'data:text/javascript;base64,' });
    expect(blocked).toEqual([]);
  });

  test('top-level navigations are never matched against the filters', () => {
    const fake = fakeSession();
    const { instance, blocked } = guard();
    const match = vi.fn(() => ({ match: true }));
    withEngine(instance, match);
    instance.attach(fake.session);
    expect(fake.request({ url: 'https://tracker.test/', resourceType: 'mainFrame' })).toEqual({});
    expect(match).not.toHaveBeenCalled();
    expect(blocked).toEqual([]);
  });

  test('nothing is blocked without an engine, with blocking off, or when the engine fails', () => {
    const noEngine = fakeSession();
    guard().instance.attach(noEngine.session);
    expect(noEngine.request({ url: 'https://tracker.test/p.gif', resourceType: 'image' })).toEqual({});

    const off = fakeSession();
    const disabled = guard({ blocking: false });
    withEngine(disabled.instance, () => ({ match: true }));
    disabled.instance.attach(off.session);
    expect(off.request({ url: 'https://tracker.test/p.gif', resourceType: 'image' })).toEqual({});

    const failing = fakeSession();
    const broken = guard();
    withEngine(broken.instance, () => {
      throw new Error('engine');
    });
    broken.instance.attach(failing.session);
    expect(failing.request({ url: 'https://tracker.test/p.gif', resourceType: 'image' })).toEqual({});
    expect(failing.request({ url: 'not a url', resourceType: 'image' })).toEqual({});
  });
});
