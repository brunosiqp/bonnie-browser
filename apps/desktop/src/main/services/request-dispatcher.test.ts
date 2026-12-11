import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  RequestDispatcher,
  compileUrlPattern,
  dispatcherFor,
  type RequestEvent,
  type RequestHandler,
  type WebRequestLike,
} from './request-dispatcher';

const mainDir = join(dirname(fileURLToPath(import.meta.url)), '..');

type Listener = (details: unknown, callback?: (response: unknown) => void) => void;

const EVENT_NAMES: RequestEvent[] = [
  'onBeforeRequest',
  'onBeforeSendHeaders',
  'onHeadersReceived',
  'onSendHeaders',
  'onResponseStarted',
  'onBeforeRedirect',
  'onCompleted',
  'onErrorOccurred',
];

/** Stands in for the request interception of one Electron session: one listener per event. */
function fakeWebRequest() {
  const listeners = new Map<RequestEvent, Listener>();
  const filters = new Map<RequestEvent, string[] | null>();
  const installs: string[] = [];
  const api: Record<string, unknown> = {};
  for (const event of EVENT_NAMES) {
    api[event] = (first: unknown, second?: unknown) => {
      const filtered = typeof first === 'object' && first !== null;
      const listener = (filtered ? second : first) as Listener | null;
      if (listener === null) {
        listeners.delete(event);
        filters.delete(event);
        installs.push(`${event}:removed`);
        return;
      }
      listeners.set(event, listener);
      filters.set(event, filtered ? (first as { urls: string[] }).urls : null);
      installs.push(`${event}:installed`);
    };
  }
  return {
    api: api as unknown as WebRequestLike,
    listeners,
    filters,
    installs,
    /** Fires a blocking event and resolves with what the session would be told. */
    ask(event: RequestEvent, details: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      return new Promise((resolve) => listeners.get(event)!({ url: 'https://example.com/', ...details }, (response) => resolve(response as Record<string, unknown>)));
    },
    /** Fires an event that expects no answer. */
    tell(event: RequestEvent, details: Record<string, unknown> = {}): void {
      listeners.get(event)!({ url: 'https://example.com/', ...details });
    },
  };
}

function setup() {
  const fake = fakeWebRequest();
  const logged: string[] = [];
  const dispatcher = new RequestDispatcher(fake.api, { log: (message) => logged.push(message) });
  return { fake, logged, dispatcher };
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('order of the handlers', () => {
  test('higher priority runs first; equal priorities keep the order of registration', async () => {
    const { fake, dispatcher } = setup();
    const calls: string[] = [];
    const handler = (id: string, priority: number): RequestHandler => ({ id, priority, onBeforeRequest: () => void calls.push(id) });
    dispatcher.register(handler('low', 1));
    dispatcher.register(handler('first-middle', 5));
    dispatcher.register(handler('high', 10));
    dispatcher.register(handler('second-middle', 5));
    expect(await fake.ask('onBeforeRequest')).toEqual({});
    expect(calls).toEqual(['high', 'first-middle', 'second-middle', 'low']);
    expect(dispatcher.handlerIds()).toEqual(calls);
  });

  test('synchronous handlers answer within the same turn', () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'a', priority: 1, onBeforeRequest: () => ({ redirectURL: 'https://a.test/' }) });
    let answer: unknown;
    fake.listeners.get('onBeforeRequest')!({ url: 'https://example.com/' }, (response) => (answer = response));
    expect(answer).toEqual({ redirectURL: 'https://a.test/' });
  });
});

describe('onBeforeRequest', () => {
  test('a cancel wins over an earlier redirect', async () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'redirect', priority: 10, onBeforeRequest: () => ({ redirectURL: 'https://elsewhere.test/' }) });
    dispatcher.register({ id: 'cancel', priority: 1, onBeforeRequest: () => ({ cancel: true }) });
    expect(await fake.ask('onBeforeRequest')).toEqual({ cancel: true });
  });

  test('the first cancel ends the chain', async () => {
    const { fake, dispatcher } = setup();
    const calls: string[] = [];
    dispatcher.register({ id: 'cancel', priority: 10, onBeforeRequest: () => (calls.push('cancel'), { cancel: true }) });
    dispatcher.register({ id: 'later', priority: 1, onBeforeRequest: () => void calls.push('later') });
    expect(await fake.ask('onBeforeRequest')).toEqual({ cancel: true });
    expect(calls).toEqual(['cancel']);
  });

  test('without a cancel the first redirect is used', async () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'second', priority: 1, onBeforeRequest: () => ({ redirectURL: 'https://second.test/' }) });
    dispatcher.register({ id: 'first', priority: 10, onBeforeRequest: () => ({ redirectURL: 'https://first.test/' }) });
    dispatcher.register({ id: 'not-a-cancel', priority: 0, onBeforeRequest: () => ({ cancel: false }) });
    expect(await fake.ask('onBeforeRequest')).toEqual({ redirectURL: 'https://first.test/' });
  });

  test('handlers that only observe leave the request alone', async () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'a', priority: 1, onBeforeRequest: () => undefined });
    dispatcher.register({ id: 'b', priority: 2, onBeforeRequest: () => 'nonsense' as never });
    expect(await fake.ask('onBeforeRequest')).toEqual({});
  });
});

describe('header events', () => {
  test('request headers are chained in priority order', async () => {
    const { fake, dispatcher } = setup();
    const seen: unknown[] = [];
    dispatcher.register({
      id: 'second',
      priority: 1,
      onBeforeSendHeaders: (details) => {
        seen.push({ ...details.requestHeaders });
        return { requestHeaders: { ...details.requestHeaders, 'X-Second': details.requestHeaders['X-First'] + '+2' } };
      },
    });
    dispatcher.register({
      id: 'first',
      priority: 10,
      onBeforeSendHeaders: (details) => {
        seen.push({ ...details.requestHeaders });
        return { requestHeaders: { ...details.requestHeaders, 'X-First': '1' } };
      },
    });
    dispatcher.register({ id: 'observer', priority: 5, onBeforeSendHeaders: (details) => void seen.push(details.url) });
    const answer = await fake.ask('onBeforeSendHeaders', { requestHeaders: { Accept: '*/*' } });
    expect(seen).toEqual([{ Accept: '*/*' }, 'https://example.com/', { Accept: '*/*', 'X-First': '1' }]);
    expect(answer).toEqual({ requestHeaders: { Accept: '*/*', 'X-First': '1', 'X-Second': '1+2' } });
  });

  test('untouched request headers are not sent back', async () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'observer', priority: 1, onBeforeSendHeaders: () => undefined });
    expect(await fake.ask('onBeforeSendHeaders', { requestHeaders: { Accept: '*/*' } })).toEqual({});
  });

  test('a cancel wins over header changes', async () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'mutate', priority: 10, onBeforeSendHeaders: () => ({ requestHeaders: { A: '1' } }) });
    dispatcher.register({ id: 'cancel', priority: 1, onBeforeSendHeaders: () => ({ cancel: true }) });
    expect(await fake.ask('onBeforeSendHeaders', { requestHeaders: {} })).toEqual({ cancel: true });
    dispatcher.register({ id: 'mutate', priority: 10, onHeadersReceived: () => ({ responseHeaders: { A: ['1'] } }) });
    dispatcher.register({ id: 'cancel', priority: 1, onHeadersReceived: () => ({ cancel: true }) });
    expect(await fake.ask('onHeadersReceived', { responseHeaders: {} })).toEqual({ cancel: true });
  });

  test('response headers and the status line are chained in priority order', async () => {
    const { fake, dispatcher } = setup();
    const seen: unknown[] = [];
    dispatcher.register({
      id: 'first',
      priority: 10,
      onHeadersReceived: (details) => ({ responseHeaders: { ...details.responseHeaders, 'x-frame-options': ['DENY'] } }),
    });
    dispatcher.register({
      id: 'second',
      priority: 5,
      onHeadersReceived: (details) => {
        seen.push(details.responseHeaders, details.statusLine);
        return { statusLine: 'HTTP/1.1 418 Teapot' };
      },
    });
    dispatcher.register({
      id: 'third',
      priority: 1,
      onHeadersReceived: (details) => void seen.push(details.responseHeaders, details.statusLine, details.statusCode),
    });
    const answer = await fake.ask('onHeadersReceived', { responseHeaders: { server: ['x'] }, statusLine: 'HTTP/1.1 200 OK', statusCode: 200 });
    const headers = { server: ['x'], 'x-frame-options': ['DENY'] };
    expect(seen).toEqual([headers, 'HTTP/1.1 200 OK', headers, 'HTTP/1.1 418 Teapot', 200]);
    expect(answer).toEqual({ responseHeaders: headers, statusLine: 'HTTP/1.1 418 Teapot' });
  });
});

describe('events that only observe', () => {
  test('reach every handler, and a failing one does not keep the others from it', async () => {
    const { fake, logged, dispatcher } = setup();
    const calls: string[] = [];
    dispatcher.register({
      id: 'broken',
      priority: 10,
      onCompleted: () => {
        throw new Error('boom');
      },
      onErrorOccurred: () => Promise.reject(new Error('late')),
    });
    dispatcher.register({ id: 'a', priority: 5, onCompleted: () => void calls.push('a:completed'), onErrorOccurred: () => void calls.push('a:error') });
    dispatcher.register({ id: 'b', priority: 1, onCompleted: () => void calls.push('b:completed'), onSendHeaders: () => void calls.push('b:send') });
    fake.tell('onCompleted');
    fake.tell('onErrorOccurred');
    fake.tell('onSendHeaders');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(['a:completed', 'b:completed', 'a:error', 'b:send']);
    expect(logged).toEqual(['request handler broken onCompleted threw: Error: boom', 'request handler broken onErrorOccurred rejected: Error: late']);
  });
});

describe('faulty and slow handlers', () => {
  test('a throwing handler is logged and skipped', async () => {
    const { fake, logged, dispatcher } = setup();
    dispatcher.register({
      id: 'broken',
      priority: 10,
      onBeforeRequest: () => {
        throw new Error('boom');
      },
      onBeforeSendHeaders: () => {
        throw new Error('boom');
      },
    });
    dispatcher.register({
      id: 'sound',
      priority: 1,
      onBeforeRequest: () => ({ redirectURL: 'https://sound.test/' }),
      onBeforeSendHeaders: () => ({ requestHeaders: { A: '1' } }),
    });
    expect(await fake.ask('onBeforeRequest')).toEqual({ redirectURL: 'https://sound.test/' });
    expect(await fake.ask('onBeforeSendHeaders', { requestHeaders: {} })).toEqual({ requestHeaders: { A: '1' } });
    expect(logged).toEqual(['request handler broken onBeforeRequest threw: Error: boom', 'request handler broken onBeforeSendHeaders threw: Error: boom']);
  });

  test('a log function that throws does not break the request either', async () => {
    const fake = fakeWebRequest();
    const dispatcher = new RequestDispatcher(fake.api, {
      log: () => {
        throw new Error('no log');
      },
    });
    dispatcher.register({
      id: 'broken',
      priority: 1,
      onBeforeRequest: () => {
        throw new Error('boom');
      },
    });
    expect(await fake.ask('onBeforeRequest')).toEqual({});
  });

  test('asynchronous handlers are awaited in order', async () => {
    const { fake, dispatcher } = setup();
    const calls: string[] = [];
    dispatcher.register({
      id: 'slow',
      priority: 10,
      onBeforeSendHeaders: async (details) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        calls.push('slow');
        return { requestHeaders: { ...details.requestHeaders, Slow: '1' } };
      },
    });
    dispatcher.register({
      id: 'after',
      priority: 1,
      onBeforeSendHeaders: (details) => {
        calls.push('after');
        return { requestHeaders: { ...details.requestHeaders, After: String(details.requestHeaders['Slow']) } };
      },
    });
    expect(await fake.ask('onBeforeSendHeaders', { requestHeaders: {} })).toEqual({ requestHeaders: { Slow: '1', After: '1' } });
    expect(calls).toEqual(['slow', 'after']);
  });

  test('an asynchronous cancel ends the chain', async () => {
    const { fake, dispatcher } = setup();
    const calls: string[] = [];
    dispatcher.register({ id: 'cancel', priority: 10, onBeforeRequest: async () => ({ cancel: true }) });
    dispatcher.register({ id: 'later', priority: 1, onBeforeRequest: () => void calls.push('later') });
    expect(await fake.ask('onBeforeRequest')).toEqual({ cancel: true });
    expect(calls).toEqual([]);
  });

  test('a handler that rejects is logged and skipped', async () => {
    const { fake, logged, dispatcher } = setup();
    dispatcher.register({ id: 'broken', priority: 10, onBeforeRequest: () => Promise.reject(new Error('late')) });
    dispatcher.register({ id: 'sound', priority: 1, onBeforeRequest: () => ({ redirectURL: 'https://sound.test/' }) });
    expect(await fake.ask('onBeforeRequest')).toEqual({ redirectURL: 'https://sound.test/' });
    expect(logged).toEqual(['request handler broken onBeforeRequest rejected: Error: late']);
  });

  test('a handler that runs out of time is logged and the request goes on without it', async () => {
    const { fake, logged, dispatcher } = setup();
    let release: (value: { cancel: boolean }) => void = () => undefined;
    dispatcher.register({
      id: 'stuck',
      priority: 10,
      timeoutMs: 15,
      onBeforeRequest: () => new Promise<{ cancel: boolean }>((resolve) => (release = resolve)),
    });
    dispatcher.register({ id: 'sound', priority: 1, onBeforeRequest: () => ({ redirectURL: 'https://sound.test/' }) });
    let answers = 0;
    const answer = await new Promise((resolve) =>
      fake.listeners.get('onBeforeRequest')!({ url: 'https://example.com/' }, (response) => {
        answers += 1;
        resolve(response);
      }),
    );
    expect(answer).toEqual({ redirectURL: 'https://sound.test/' });
    expect(logged).toEqual(['request handler stuck onBeforeRequest gave no answer in 15 ms; the request went on without it']);
    // An answer that arrives after the deadline changes nothing and is not delivered twice.
    release({ cancel: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answers).toBe(1);
  });
});

describe('registration', () => {
  test('a removed handler is no longer called', async () => {
    const { fake, dispatcher } = setup();
    const remove = dispatcher.register({ id: 'cancel', priority: 10, onBeforeRequest: () => ({ cancel: true }) });
    dispatcher.register({ id: 'observer', priority: 1, onBeforeRequest: () => undefined });
    expect(await fake.ask('onBeforeRequest')).toEqual({ cancel: true });
    remove();
    expect(await fake.ask('onBeforeRequest')).toEqual({});
    expect(dispatcher.handlerIds()).toEqual(['observer']);
    remove();
    expect(dispatcher.handlerIds()).toEqual(['observer']);
  });

  test('a listener exists in the session only while a handler wants the event', () => {
    const { fake, dispatcher } = setup();
    expect(fake.installs).toEqual([]);
    const removeA = dispatcher.register({ id: 'a', priority: 1, onBeforeRequest: () => undefined });
    const removeB = dispatcher.register({ id: 'b', priority: 1, onBeforeRequest: () => undefined, onCompleted: () => undefined });
    expect(fake.installs).toEqual(['onBeforeRequest:installed', 'onCompleted:installed']);
    removeB();
    expect(fake.installs).toEqual(['onBeforeRequest:installed', 'onCompleted:installed', 'onCompleted:removed']);
    removeA();
    expect(fake.installs).toEqual(['onBeforeRequest:installed', 'onCompleted:installed', 'onCompleted:removed', 'onBeforeRequest:removed']);
    expect(fake.listeners.size).toBe(0);
  });

  test('registering an id again replaces the earlier handler', async () => {
    const { fake, dispatcher } = setup();
    const removeOld = dispatcher.register({ id: 'same', priority: 1, onBeforeRequest: () => ({ cancel: true }) });
    dispatcher.register({ id: 'same', priority: 1, onBeforeRequest: () => ({ redirectURL: 'https://new.test/' }) });
    expect(dispatcher.handlerIds()).toEqual(['same']);
    expect(await fake.ask('onBeforeRequest')).toEqual({ redirectURL: 'https://new.test/' });
    removeOld();
    expect(dispatcher.handlerIds()).toEqual(['same']);
  });

  test('a handler removed during a dispatch still finishes that dispatch', async () => {
    const { fake, dispatcher } = setup();
    const calls: string[] = [];
    const remove = dispatcher.register({ id: 'late', priority: 1, onBeforeRequest: () => void calls.push('late') });
    dispatcher.register({ id: 'remover', priority: 10, onBeforeRequest: () => remove() });
    await fake.ask('onBeforeRequest');
    await fake.ask('onBeforeRequest');
    expect(calls).toEqual(['late']);
  });
});

describe('URL patterns', () => {
  test('the session filter is the union of the patterns of the handlers', () => {
    const { fake, dispatcher } = setup();
    dispatcher.register({ id: 'web', priority: 1, urls: ['http://*/*', 'https://*/*'], onBeforeRequest: () => undefined });
    expect(fake.filters.get('onBeforeRequest')).toEqual(['http://*/*', 'https://*/*']);
    dispatcher.register({ id: 'same', priority: 1, urls: ['https://*/*', 'http://*/*'], onBeforeRequest: () => undefined });
    expect(fake.installs).toEqual(['onBeforeRequest:installed']);
    const removeFiles = dispatcher.register({ id: 'files', priority: 1, urls: ['file:///*'], onBeforeRequest: () => undefined });
    expect(fake.filters.get('onBeforeRequest')).toEqual(['file:///*', 'http://*/*', 'https://*/*']);
    const removeAll = dispatcher.register({ id: 'all', priority: 1, onBeforeRequest: () => undefined });
    expect(fake.filters.get('onBeforeRequest')).toBeNull();
    removeAll();
    removeFiles();
    expect(fake.filters.get('onBeforeRequest')).toEqual(['http://*/*', 'https://*/*']);
  });

  test('a handler is not called for a request outside its own patterns', async () => {
    const { fake, dispatcher } = setup();
    const calls: string[] = [];
    dispatcher.register({ id: 'web', priority: 2, urls: ['http://*/*', 'https://*/*'], onBeforeRequest: () => void calls.push('web') });
    dispatcher.register({ id: 'one-site', priority: 1, urls: ['*://*.example.org/*'], onCompleted: () => void calls.push('one-site') });
    dispatcher.register({ id: 'all', priority: 0, onBeforeRequest: () => void calls.push('all'), onCompleted: () => void calls.push('all') });
    await fake.ask('onBeforeRequest', { url: 'bonnie://settings/' });
    await fake.ask('onBeforeRequest', { url: 'https://example.com/a' });
    fake.tell('onCompleted', { url: 'https://example.com/a' });
    fake.tell('onCompleted', { url: 'https://www.example.org/a' });
    expect(calls).toEqual(['all', 'web', 'all', 'all', 'one-site', 'all']);
  });

  test('patterns compile to the usual match rules', () => {
    const matches = (pattern: string, url: string) => compileUrlPattern(pattern).test(url);
    expect(matches('http://*/*', 'http://example.com/')).toBe(true);
    expect(matches('http://*/*', 'http://example.com:8080/a?b=c')).toBe(true);
    expect(matches('http://*/*', 'https://example.com/')).toBe(false);
    expect(matches('*://example.com/*', 'https://example.com/x')).toBe(true);
    expect(matches('*://example.com/*', 'ftp://example.com/x')).toBe(false);
    expect(matches('https://*.example.com/*', 'https://example.com/')).toBe(true);
    expect(matches('https://*.example.com/*', 'https://a.b.example.com:444/')).toBe(true);
    expect(matches('https://*.example.com/*', 'https://badexample.com/')).toBe(false);
    expect(matches('https://example.com/api/*', 'https://example.com/api/v1')).toBe(true);
    expect(matches('https://example.com/api/*', 'https://example.com/other')).toBe(false);
    expect(matches('https://example.com/a.b', 'https://example.com/aXb')).toBe(false);
    expect(matches('<all_urls>', 'bonnie://newtab/')).toBe(true);
    expect(() => compileUrlPattern('example.com')).toThrow('Invalid URL pattern');
  });
});

describe('sessions', () => {
  test('each session has its own dispatcher, and only one', async () => {
    const first = fakeWebRequest();
    const second = fakeWebRequest();
    const sessionA = { webRequest: first.api };
    const sessionB = { webRequest: second.api };
    expect(dispatcherFor(sessionA)).toBe(dispatcherFor(sessionA));
    expect(dispatcherFor(sessionA)).not.toBe(dispatcherFor(sessionB));

    dispatcherFor(sessionA).register({ id: 'guard', priority: 1, onBeforeRequest: () => ({ cancel: true }) });
    expect(second.listeners.size).toBe(0);
    dispatcherFor(sessionB).register({ id: 'guard', priority: 1, onBeforeRequest: () => ({ redirectURL: 'https://b.test/' }) });
    expect(await first.ask('onBeforeRequest')).toEqual({ cancel: true });
    expect(await second.ask('onBeforeRequest')).toEqual({ redirectURL: 'https://b.test/' });
    expect(dispatcherFor(sessionA).handlerIds()).toEqual(['guard']);
  });
});

describe('ownership of the request listeners', () => {
  test('no other source of the main process reaches the request interception of a session', () => {
    // Assembled here so that this file does not match itself.
    const needle = ['.webRequest', '.'].join('');
    const offenders = sources(mainDir)
      .filter((file) => !file.endsWith(join('services', 'request-dispatcher.ts')))
      .filter((file) => readFileSync(file, 'utf8').includes(needle))
      .map((file) => relative(mainDir, file));
    expect(offenders).toEqual([]);
  });
});

describe('cost', () => {
  test('three handlers add at most 0.05 ms to a request', () => {
    const { fake, dispatcher } = setup();
    let observed = 0;
    for (const [id, priority] of [['a', 3], ['b', 2], ['c', 1]] as const) {
      dispatcher.register({
        id,
        priority,
        urls: ['http://*/*', 'https://*/*'],
        onBeforeRequest: (details) => (details.url.length === 0 ? { cancel: true } : undefined),
        onBeforeSendHeaders: (details) => (id === 'b' ? { requestHeaders: { ...details.requestHeaders, 'Sec-GPC': '1' } } : undefined),
        onHeadersReceived: () => undefined,
        onCompleted: () => void (observed += 1),
      });
    }
    const beforeRequest = fake.listeners.get('onBeforeRequest')!;
    const beforeSendHeaders = fake.listeners.get('onBeforeSendHeaders')!;
    const headersReceived = fake.listeners.get('onHeadersReceived')!;
    const completed = fake.listeners.get('onCompleted')!;
    const details = {
      id: 1,
      url: 'https://example.com/assets/app.js?v=1',
      method: 'GET',
      resourceType: 'script',
      requestHeaders: { Accept: '*/*', 'User-Agent': 'x' },
      responseHeaders: { 'content-type': ['text/javascript'] },
      statusLine: 'HTTP/1.1 200 OK',
      statusCode: 200,
    };
    let answered = 0;
    const answer = () => void (answered += 1);
    // One request crosses the dispatcher four times: three events that can change it and one that observes.
    const request = () => {
      beforeRequest(details, answer);
      beforeSendHeaders(details, answer);
      headersReceived(details, answer);
      completed(details);
    };
    for (let i = 0; i < 20_000; i++) request();
    answered = 0;
    observed = 0;
    const rounds = 200_000;
    const started = performance.now();
    for (let i = 0; i < rounds; i++) request();
    const mean = (performance.now() - started) / rounds;
    expect(answered).toBe(rounds * 3);
    expect(observed).toBe(rounds * 3);
    console.log(`request dispatcher: ${mean.toFixed(5)} ms per request with three handlers (four events, handler time included)`);
    expect(mean).toBeLessThanOrEqual(0.05);
  });
});
