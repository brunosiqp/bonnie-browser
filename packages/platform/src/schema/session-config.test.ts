import { describe, expect, it } from 'vitest';
import { resolveKey, normalizeShortcut } from '../engine/input.js';
import { buildChromiumArgs } from '../engine/chromium-proc.js';
import { resolveChromiumExecutable } from '../engine/resolve-executable.js';
import { MouseClickSchema, SessionPageQuerySchema } from './requests.js';
import {
  DEFAULT_SESSION_DEFAULTS,
  SessionConfigSchema,
  redactSessionConfig,
  resolveSessionSettings,
} from './session-config.js';

describe('SessionConfigSchema', () => {
  it('accepts an empty configuration and applies the documented defaults', () => {
    const settings = resolveSessionSettings(SessionConfigSchema.parse({}));
    expect(settings).toMatchObject({
      headless: false,
      viewport: { width: 1440, height: 900 },
      recording: true,
      proxy: null,
      idleTimeoutMs: 5 * 60_000,
      maxDurationMs: 20 * 60_000,
      liveViewReadOnly: false,
      profileName: null,
      profilePersist: false,
    });
    expect(DEFAULT_SESSION_DEFAULTS.idleTimeoutMs).toBe(300_000);
  });

  it('maps the wire format to engine settings', () => {
    const config = SessionConfigSchema.parse({
      session: {
        initial_url: 'https://example.com/',
        tags: ['a', 'b', 'a'],
        recording: { active: false },
        proxy: { type: 'custom', server: 'http://proxy.local:3128', username: 'u', password: 'p', active: true },
        timeout: { max_duration: 10, idle_timeout: -1 },
        live_view: { read_only: true },
      },
      browser: {
        headless: { active: true },
        viewport: { width: 800, height: 600 },
        profile: { name: 'work', persist: true },
        adblock: { active: true },
        popup_blocker: { active: false },
        extensions: ['ext-1'],
      },
    });
    expect(resolveSessionSettings(config)).toMatchObject({
      headless: true,
      viewport: { width: 800, height: 600 },
      initialUrl: 'https://example.com/',
      tags: ['a', 'b'],
      recording: false,
      proxy: { server: 'http://proxy.local:3128', username: 'u', password: 'p' },
      idleTimeoutMs: null,
      maxDurationMs: 600_000,
      liveViewReadOnly: true,
      profileName: 'work',
      profilePersist: true,
      popupBlocker: false,
    });
  });

  it('drops unknown keys instead of failing', () => {
    const parsed = SessionConfigSchema.parse({ session: { future_field: 1 }, something_else: true });
    expect(parsed).toEqual({ session: {} });
  });

  it('rejects invalid values', () => {
    expect(SessionConfigSchema.safeParse({ browser: { viewport: { width: 10 } } }).success).toBe(false);
    expect(SessionConfigSchema.safeParse({ session: { timeout: { idle_timeout: 0 } } }).success).toBe(false);
    expect(SessionConfigSchema.safeParse({ session: { tags: 'x' } }).success).toBe(false);
    expect(SessionConfigSchema.safeParse({ browser: { profile: { name: '../escape' } } }).success).toBe(false);
  });

  it('only accepts custom proxies with a server', () => {
    expect(SessionConfigSchema.safeParse({ session: { proxy: { active: true } } }).success).toBe(false);
    expect(SessionConfigSchema.safeParse({ session: { proxy: { active: true, type: 'managed' } } }).success).toBe(false);
    expect(SessionConfigSchema.safeParse({ session: { proxy: { active: false } } }).success).toBe(true);
    const inactive = SessionConfigSchema.parse({
      session: { proxy: { type: 'custom', server: 'http://p:1', active: false } },
    });
    expect(resolveSessionSettings(inactive).proxy).toBeNull();
  });

  it('redacts the proxy password before a configuration is stored', () => {
    const config = SessionConfigSchema.parse({
      session: { proxy: { type: 'custom', server: 'http://p:1', username: 'u', password: 'secret', active: true } },
    });
    expect(JSON.stringify(redactSessionConfig(config))).not.toContain('secret');
    expect(config.session?.proxy?.password).toBe('secret');
  });
});

describe('request schemas', () => {
  it('requires coordinates or a selector for a click, never both', () => {
    expect(MouseClickSchema.safeParse({ x: 1, y: 2 }).success).toBe(true);
    expect(MouseClickSchema.safeParse({ selector: '#a' }).success).toBe(true);
    expect(MouseClickSchema.safeParse({ x: 1, y: 2, selector: '#a' }).success).toBe(false);
    expect(MouseClickSchema.safeParse({ x: 1 }).success).toBe(false);
    expect(MouseClickSchema.safeParse({}).success).toBe(false);
  });

  it('parses list query strings', () => {
    const query = SessionPageQuerySchema.parse({ page: '2', limit: '20', tags: 'a, b', proxy: 'true' });
    expect(query).toMatchObject({ page: 2, limit: 20, tags: ['a', 'b'], proxy: true, sort_order: 'asc' });
    expect(SessionPageQuerySchema.safeParse({ limit: '15' }).success).toBe(false);
  });
});

describe('chromium-proc launch arguments', () => {
  const base = {
    sessionId: 's',
    workDir: '/work',
    userDataDir: '/work/user-data',
    headless: true,
    viewport: { width: 1000, height: 700 },
    proxy: null,
    popupBlocker: true,
    disableWebSecurity: false,
    fullscreen: false,
  };

  it('uses a debugging pipe instead of a port, and a dedicated profile directory', () => {
    const args = buildChromiumArgs(base);
    expect(args).toContain('--remote-debugging-pipe');
    expect(args.some((arg) => arg.includes('remote-debugging-port') || arg.includes('remote-debugging-address'))).toBe(false);
    expect(args).toContain('--user-data-dir=/work/user-data');
    expect(args).toContain('--no-first-run');
    expect(args).toContain('--headless=new');
    expect(args).toContain('--window-size=1000,700');
    expect(args.some((arg) => arg.startsWith('--proxy-server'))).toBe(false);
  });

  it('adds the proxy and leaves headless out for visible sessions', () => {
    const args = buildChromiumArgs({ ...base, headless: false, proxy: { server: 'http://proxy.local:3128' } });
    expect(args).toContain('--proxy-server=http://proxy.local:3128');
    expect(args).not.toContain('--headless=new');
  });
});

describe('resolveChromiumExecutable', () => {
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const env = { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' };

  it('follows the order: option, environment, Chrome, Edge', () => {
    const all = new Set(['C:\\custom.exe', 'C:\\env.exe', chrome, edge]);
    const exists = (file: string): boolean => all.has(file);
    expect(resolveChromiumExecutable({ executablePath: 'C:\\custom.exe', env, platform: 'win32', exists })).toEqual({
      path: 'C:\\custom.exe',
      source: 'option',
    });
    expect(
      resolveChromiumExecutable({ env: { ...env, BONNIE_CHROMIUM: 'C:\\env.exe' }, platform: 'win32', exists }),
    ).toEqual({ path: 'C:\\env.exe', source: 'env' });
    expect(resolveChromiumExecutable({ env, platform: 'win32', exists })).toEqual({ path: chrome, source: 'chrome' });
    expect(resolveChromiumExecutable({ env, platform: 'win32', exists: (file) => file === edge })).toEqual({
      path: edge,
      source: 'edge',
    });
    expect(resolveChromiumExecutable({ env, platform: 'win32', exists: () => false })).toBeNull();
  });

  it('finds browsers on macOS and Linux', () => {
    expect(
      resolveChromiumExecutable({
        env: {},
        platform: 'darwin',
        exists: (file) => file === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      })?.source,
    ).toBe('chrome');
    expect(
      resolveChromiumExecutable({ env: {}, platform: 'linux', exists: (file) => file === '/usr/bin/microsoft-edge' })
        ?.source,
    ).toBe('edge');
  });

  it('fails loudly when an explicit path is wrong', () => {
    expect(() => resolveChromiumExecutable({ executablePath: 'C:\\missing.exe', exists: () => false })).toThrow();
    expect(() =>
      resolveChromiumExecutable({ env: { BONNIE_CHROMIUM: '/missing' }, exists: () => false }),
    ).toThrow();
  });
});

describe('keyboard helpers', () => {
  it('resolves named keys, letters and digits', () => {
    expect(resolveKey('Enter')).toMatchObject({ key: 'Enter', keyCode: 13 });
    expect(resolveKey('ctrl')).toMatchObject({ key: 'Control', modifier: 'Control' });
    expect(resolveKey('a')).toMatchObject({ code: 'KeyA', keyCode: 65, text: 'a' });
    expect(resolveKey('7')).toMatchObject({ code: 'Digit7', keyCode: 55 });
    expect(resolveKey('F5')).toMatchObject({ key: 'F5', keyCode: 116 });
    expect(() => resolveKey('NotAKey')).toThrow(/Unknown key/);
  });

  it('splits combined shortcuts', () => {
    expect(normalizeShortcut(['Control+Shift', 'p'])).toEqual(['Control', 'Shift', 'p']);
    expect(normalizeShortcut(['+'])).toEqual(['+']);
  });
});
