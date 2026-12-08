import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserStore, inputToUrl, resolveInput } from './index.js';

describe('inputToUrl', () => {
  it.each([
    ['example.com', 'https://example.com/'],
    ['  example.com  ', 'https://example.com/'],
    ['www.example.co.uk/path?q=1#top', 'https://www.example.co.uk/path?q=1#top'],
    ['example.com:8443/x', 'https://example.com:8443/x'],
    ['EXAMPLE.com', 'https://example.com/'],
    ['xn--bcher-kva.example', 'https://xn--bcher-kva.example/'],
    ['https://example.com/a b'.replace(' ', '%20'), 'https://example.com/a%20b'],
    ['http://example.com', 'http://example.com/'],
    ['HTTPS://Example.com/Path', 'https://example.com/Path'],
    ['localhost', 'http://localhost/'],
    ['localhost:3000/app', 'http://localhost:3000/app'],
    ['app.localhost:5173', 'http://app.localhost:5173/'],
    ['127.0.0.1', 'http://127.0.0.1/'],
    ['192.168.1.10:8080/admin', 'http://192.168.1.10:8080/admin'],
    ['[::1]:9000', 'http://[::1]:9000/'],
    ['[2001:db8::1]/x', 'http://[2001:db8::1]/x'],
    ['http://intranet', 'http://intranet/'],
    ['intranet/wiki', 'http://intranet/wiki'],
    ['devbox:8080', 'http://devbox:8080/'],
    ['about:blank', 'about:blank'],
    ['about:config', 'about:config'],
    ['bonnie://settings/privacy', 'bonnie://settings/privacy'],
    ['bonnie:home', 'bonnie:home'],
    ['file:///C:/Users/test/readme.txt', 'file:///C:/Users/test/readme.txt'],
    ['view-source:https://example.com', 'view-source:https://example.com'],
    ['data:text/plain,hello world', 'data:text/plain,hello world'],
  ])('treats %j as a URL', (input, expected) => {
    expect(inputToUrl(input)).toBe(expected);
  });

  it.each([
    '',
    '   ',
    'hello',
    'hello world',
    'what is example.com',
    'example.com is down',
    'intranet',
    '3.14',
    '1.2.3',
    '999.1.1.1',
    'version 1.2.3.4',
    'user@example.com',
    'mailto:user@example.com',
    'javascript:alert(1)',
    'define:word',
    'c++',
    'foo..bar',
    '-bad.example',
    'example.c',
    'example.123',
    'https://',
    'http://exa mple.com',
    'example.com:99999',
    '?query',
    '.com',
  ])('treats %j as a search', (input) => {
    expect(inputToUrl(input)).toBeNull();
  });
});

describe('resolveInput', () => {
  const template = 'https://search.test/?q=%s';

  it('builds a search URL with an encoded query', () => {
    expect(resolveInput('  cats & dogs?  ', template)).toEqual({
      kind: 'search',
      query: 'cats & dogs?',
      url: 'https://search.test/?q=cats%20%26%20dogs%3F',
    });
  });

  it('returns URLs and falls back to a blank page for empty input', () => {
    expect(resolveInput('example.com', template)).toEqual({ kind: 'url', url: 'https://example.com/' });
    expect(resolveInput('   ', template)).toEqual({ kind: 'url', url: 'about:blank' });
  });
});

describe('searchEngines', () => {
  let store: BrowserStore;

  beforeEach(() => {
    store = new BrowserStore(':memory:');
  });

  afterEach(() => store.close());

  it('ships the default engines', () => {
    const engines = store.searchEngines.list();
    expect(engines.map((e) => e.name)).toEqual(['DuckDuckGo', 'Google', 'Bing', 'Brave', 'Startpage']);
    for (const engine of engines) {
      expect(engine.builtin).toBe(true);
      expect(engine.searchUrl).toMatch(/^https:\/\/.*%s/);
      if (engine.suggestUrl !== null) expect(engine.suggestUrl).toMatch(/^https:\/\/.*%s/);
    }
    expect(store.searchEngines.get('startpage')?.suggestUrl).toBeNull();
    expect(store.searchEngines.getDefault().id).toBe('duckduckgo');
  });

  it('resolves input with the selected default engine', () => {
    expect(store.searchEngines.resolveInput('rust book')).toEqual({
      kind: 'search',
      query: 'rust book',
      url: 'https://duckduckgo.com/?q=rust%20book',
    });
    store.searchEngines.setDefault('google');
    expect(store.settings.get('searchEngine')).toBe('google');
    expect(store.searchEngines.resolveInput('rust book').url).toBe('https://www.google.com/search?q=rust%20book');
    expect(store.searchEngines.resolveInput('rust-lang.org')).toEqual({ kind: 'url', url: 'https://rust-lang.org/' });
    expect(() => store.searchEngines.setDefault('missing')).toThrow();
  });

  it('builds search and suggestion URLs', () => {
    expect(store.searchEngines.buildSearchUrl('a b', 'bing')).toBe('https://www.bing.com/search?q=a%20b');
    expect(store.searchEngines.buildSuggestUrl('a b')).toBe('https://duckduckgo.com/ac/?q=a%20b&type=list');
    expect(store.searchEngines.buildSuggestUrl('a b', 'startpage')).toBeNull();
    expect(() => store.searchEngines.buildSearchUrl('x', 'missing')).toThrow();
  });

  it('adds, updates and removes custom engines', () => {
    const custom = store.searchEngines.add({ name: 'My Search!', searchUrl: 'https://my.test/find?q=%s' });
    expect(custom).toMatchObject({ id: 'my-search', builtin: false, suggestUrl: null });
    expect(store.searchEngines.add({ name: 'My Search', searchUrl: 'https://my2.test/?q=%s' }).id).toBe('my-search-2');
    expect(store.searchEngines.list()).toHaveLength(7);
    expect(() => store.searchEngines.add({ name: 'Bad', searchUrl: 'https://bad.test/' })).toThrow(/%s/);
    expect(() => store.searchEngines.add({ name: 'Bad', searchUrl: 'javascript:%s' })).toThrow();
    expect(() => store.searchEngines.add({ id: 'google', name: 'Dup', searchUrl: 'https://d.test/?q=%s' })).toThrow(/exists/);

    const updated = store.searchEngines.update('my-search', { name: 'Mine', suggestUrl: 'https://my.test/s?q=%s' });
    expect(updated).toMatchObject({ name: 'Mine', searchUrl: 'https://my.test/find?q=%s', suggestUrl: 'https://my.test/s?q=%s' });

    store.searchEngines.setDefault('my-search');
    expect(store.searchEngines.remove('my-search')).toBe(true);
    expect(store.searchEngines.remove('my-search')).toBe(false);
    expect(store.searchEngines.getDefault().id).toBe('duckduckgo');

    store.searchEngines.remove('duckduckgo');
    expect(store.searchEngines.getDefault().id).toBe('google');
  });
});
