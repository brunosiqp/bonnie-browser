import { describe, expect, it } from 'vitest';
import { buildChromiumArgs, isReservedDebuggingSwitch, toTargetDocument, toVersionDocument } from './chromium-proc.js';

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

const FORBIDDEN = /remote-debugging-(port|address|targets|io-pipes|socket-name)|remote-allow-origins/i;

describe('chromium-proc debugging endpoint switches', () => {
  it('launches with a debugging pipe and no port switches', () => {
    const args = buildChromiumArgs(base);
    expect(args.filter((arg) => arg === '--remote-debugging-pipe')).toHaveLength(1);
    expect(args.some((arg) => FORBIDDEN.test(arg))).toBe(false);
    expect(args[args.length - 1]).toBe('about:blank');
  });

  it('strips every switch that could open or redirect a debugging endpoint', () => {
    const hostile = [
      '--remote-debugging-port=9222',
      '--remote-debugging-port',
      '--REMOTE-DEBUGGING-PORT=9222',
      '-remote-debugging-port=9222',
      '/remote-debugging-port=9222',
      ' --remote-debugging-port=9222',
      '--remote-debugging-address=0.0.0.0',
      '--remote-allow-origins=*',
      '--remote-debugging-targets=all',
      '--remote-debugging-io-pipes=3,4',
      '--remote-debugging-socket-name=x',
      '--remote-debugging-pipe=cbor',
    ];
    const fromSession = buildChromiumArgs({ ...base, extraArgs: [...hostile, '--lang=pt-BR'] });
    const fromDriver = buildChromiumArgs(base, [...hostile, '--force-device-scale-factor=2']);
    const fromBoth = buildChromiumArgs({ ...base, extraArgs: hostile }, hostile);
    for (const args of [fromSession, fromDriver, fromBoth]) {
      expect(args.some((arg) => FORBIDDEN.test(arg))).toBe(false);
      expect(args.filter((arg) => /remote-debugging-pipe/i.test(arg))).toEqual(['--remote-debugging-pipe']);
    }
    // Unrelated switches are kept.
    expect(fromSession).toContain('--lang=pt-BR');
    expect(fromDriver).toContain('--force-device-scale-factor=2');
  });

  it('recognises reserved switches without touching look-alikes', () => {
    expect(isReservedDebuggingSwitch('--remote-debugging-port=0')).toBe(true);
    expect(isReservedDebuggingSwitch('--remote-allow-origins')).toBe(true);
    expect(isReservedDebuggingSwitch('--remote-debugging-portal=1')).toBe(false);
    expect(isReservedDebuggingSwitch('--proxy-server=http://remote-debugging-port:1')).toBe(false);
    expect(isReservedDebuggingSwitch('https://example.com/?--remote-debugging-port=1')).toBe(false);
    expect(isReservedDebuggingSwitch('about:blank')).toBe(false);
  });
});

describe('chromium-proc discovery documents', () => {
  it('maps Browser.getVersion to the /json/version keys', () => {
    const document = toVersionDocument(
      {
        protocolVersion: '1.3',
        product: 'Chrome/158.0.8127.108',
        revision: '@5ff9b21a',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
        jsVersion: '15.8.62.84',
      },
      'browser-guid',
    );
    expect(document).toEqual({
      Browser: 'Chrome/158.0.8127.108',
      'Protocol-Version': '1.3',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
      'V8-Version': '15.8.62.84',
      'WebKit-Version': '537.36 (@5ff9b21a)',
      webSocketDebuggerUrl: '/devtools/browser/browser-guid',
    });
  });

  it('maps a target to a /json/list entry', () => {
    expect(
      toTargetDocument({ targetId: 'ABC', type: 'page', title: 'Title', url: 'https://example.com/', attached: true }),
    ).toEqual({
      description: '',
      id: 'ABC',
      title: 'Title',
      type: 'page',
      url: 'https://example.com/',
      webSocketDebuggerUrl: '/devtools/page/ABC',
    });
  });
});
