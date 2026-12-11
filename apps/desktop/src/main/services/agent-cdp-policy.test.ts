import { describe, expect, test } from 'vitest';
import { forwardedTabParams, sessionDownloadDirAllowed, streamHandleOf, tabCommandRefusal, type TabCommandContext } from './agent-cdp-policy';

const UPLOADS = 'C:\\data\\platform\\sessions\\s1\\uploads';
const context: TabCommandContext = { uploadDirs: [UPLOADS], platform: 'win32', canonical: (path) => path };
const allowed = (method: string, params?: Record<string, unknown>, ctx = context) => tabCommandRefusal(method, params, ctx) === null;

describe('commands of page automation', () => {
  test('what Playwright and Puppeteer send to a page goes through', () => {
    for (const method of [
      'Page.enable',
      'Page.getFrameTree',
      'Page.setLifecycleEventsEnabled',
      'Page.addScriptToEvaluateOnNewDocument',
      'Page.createIsolatedWorld',
      'Page.captureScreenshot',
      'Page.getLayoutMetrics',
      'Page.handleJavaScriptDialog',
      'Page.setInterceptFileChooserDialog',
      'Page.setBypassCSP',
      'Page.bringToFront',
      'Page.reload',
      'Page.printToPDF',
      'Runtime.enable',
      'Runtime.evaluate',
      'Runtime.callFunctionOn',
      'Runtime.addBinding',
      'Runtime.runIfWaitingForDebugger',
      'DOM.getDocument',
      'DOM.querySelector',
      'DOM.describeNode',
      'DOM.getContentQuads',
      'CSS.enable',
      'Input.dispatchMouseEvent',
      'Input.dispatchKeyEvent',
      'Input.insertText',
      'Input.dispatchTouchEvent',
      'Network.enable',
      'Network.setExtraHTTPHeaders',
      'Network.getCookies',
      'Network.setCookie',
      'Network.getResponseBody',
      'Emulation.setDeviceMetricsOverride',
      'Emulation.setEmulatedMedia',
      'Emulation.setFocusEmulationEnabled',
      'Fetch.enable',
      'Fetch.fulfillRequest',
      'Fetch.getResponseBody',
      'Log.enable',
      'Console.enable',
      'Accessibility.getFullAXTree',
      'Overlay.highlightNode',
      'Performance.getMetrics',
      'Profiler.startPreciseCoverage',
      'Debugger.enable',
      'Security.setIgnoreCertificateErrors',
      'Target.setAutoAttach',
      'Target.detachFromTarget',
      'Target.getTargetInfo',
      'Browser.getVersion',
      'Storage.getCookies',
      'Storage.clearDataForOrigin',
    ]) {
      expect(tabCommandRefusal(method, {}, context), method).toBeNull();
    }
    expect(allowed('Page.navigate', { url: 'https://example.com/' })).toBe(true);
    expect(allowed('Page.navigate', { url: 'about:blank' })).toBe(true);
    expect(allowed('Fetch.continueRequest', { requestId: '1' })).toBe(true);
    expect(allowed('Fetch.continueRequest', { requestId: '1', url: 'https://example.com/x' })).toBe(true);
  });

  test('domains and commands outside the list are refused', () => {
    for (const method of [
      'IO.read',
      'IO.close',
      'IO.resolveBlob',
      'Tracing.start',
      'Tracing.end',
      'SystemInfo.getInfo',
      'SystemInfo.getProcessInfo',
      'Memory.getDOMCounters',
      'Tethering.bind',
      'Cast.enable',
      'Extensions.loadUnpacked',
      'PWA.install',
      'FileSystem.getDirectory',
      'DeviceAccess.enable',
      'HeadlessExperimental.beginFrame',
      'BackgroundService.startObserving',
      'Autofill.trigger',
      'Browser.close',
      'Browser.setDownloadBehavior',
      'Browser.grantPermissions',
      'Browser.getWindowForTarget',
      'Browser.crash',
      'Target.getTargets',
      'Target.attachToTarget',
      'Target.createTarget',
      'Target.exposeDevToolsProtocol',
      'Target.setDiscoverTargets',
      'Target.getBrowserContexts',
      'Target.createBrowserContext',
      'Storage.getInterestGroupDetails',
      'Storage.getSharedStorageEntries',
      'Storage.setStorageBucketTracking',
      'Page.setDownloadBehavior',
      'Page.crash',
      'Network.loadNetworkResource',
      'Network.takeResponseBodyForInterceptionAsStream',
      'Fetch.takeResponseBodyAsStream',
      'Inspector.disable',
      'Page.setRPHRegistrationMode',
      'SomethingNew.fromALaterVersion',
    ]) {
      expect(tabCommandRefusal(method, {}, context), method).toMatch(/is not available in an agent session/);
    }
  });

  test('malformed method names are refused', () => {
    for (const method of ['', 'Page', '.navigate', 'Page.', 'Page.navigate.extra', 'Page navigate', 42, null, undefined, {}]) {
      expect(tabCommandRefusal(method, {}, context), JSON.stringify(method)).not.toBeNull();
    }
  });

  test('a command cannot be pointed at another browser context', () => {
    expect(allowed('Storage.getCookies', { browserContextId: 'ABC' })).toBe(false);
    expect(allowed('Storage.clearCookies', { browserContextId: 'ABC' })).toBe(false);
    expect(allowed('Network.getCookies', { browserContextId: 'ABC' })).toBe(false);
    expect(allowed('Target.getTargetInfo', { targetId: 'other' })).toBe(false);
  });
});

describe('navigation', () => {
  test('a page is only sent to addresses an agent session may open', () => {
    for (const url of ['bonnie://passwords/', 'bon\tnie://passwords/', ' FILE:///C:/Windows/win.ini', 'chrome://gpu', 'devtools://devtools/x', 'view-source:https://example.com', 'javascript:alert(1)', 'chrome-untrusted://x/', '', undefined, 7]) {
      expect(allowed('Page.navigate', { url }), JSON.stringify(url)).toBe(false);
    }
    expect(allowed('Page.navigate', undefined)).toBe(false);
  });

  test('a rewritten request stays on the web', () => {
    for (const url of ['file:///C:/Windows/win.ini', 'bonnie://settings/', 'chrome://gpu', 'data:text/html,x']) {
      expect(allowed('Fetch.continueRequest', { requestId: '1', url }), url).toBe(false);
      expect(allowed('Network.continueInterceptedRequest', { interceptionId: '1', url }), url).toBe(false);
    }
  });
});

describe('files', () => {
  test('a file input only takes files from the upload directory of the session', () => {
    expect(allowed('DOM.setFileInputFiles', { files: [`${UPLOADS}\\report.pdf`], nodeId: 1 })).toBe(true);
    expect(allowed('DOM.setFileInputFiles', { files: [`${UPLOADS.toLowerCase()}\\a.txt`, `${UPLOADS}\\sub\\b.txt`] })).toBe(true);
    expect(allowed('DOM.setFileInputFiles', { files: [] })).toBe(true);
    for (const files of [
      ['C:\\Users\\me\\.ssh\\id_rsa'],
      ['C:\\Windows\\win.ini'],
      [`${UPLOADS}\\..\\..\\..\\api-key`],
      [`${UPLOADS}\\..\\user-data\\Cookies`],
      [UPLOADS],
      [`${UPLOADS}-other\\a.txt`],
      ['C:\\data\\platform\\sessions\\s2\\uploads\\a.txt'],
      [`\\\\?\\${UPLOADS}\\a.txt`],
      ['\\\\server\\share\\a.txt'],
      ['a.txt'],
      [''],
      [`${UPLOADS}\\ok.txt`, 'C:\\Windows\\win.ini'],
      [`${UPLOADS}\\a\u0000.txt`],
      'C:\\Windows\\win.ini',
      [1],
      undefined,
    ]) {
      expect(allowed('DOM.setFileInputFiles', { files }), JSON.stringify(files)).toBe(false);
    }
  });

  test('a link inside the upload directory does not lead out of it', () => {
    const linked: TabCommandContext = { ...context, canonical: (path) => (path.startsWith(`${UPLOADS}\\link`) ? 'C:\\Users\\me\\secret.txt' : path) };
    expect(allowed('DOM.setFileInputFiles', { files: [`${UPLOADS}\\link`] }, linked)).toBe(false);
    expect(allowed('DOM.setFileInputFiles', { files: [`${UPLOADS}\\plain.txt`] }, linked)).toBe(true);
  });

  test('a session without an upload directory attaches no file', () => {
    const none: TabCommandContext = { uploadDirs: [], platform: 'win32', canonical: (path) => path };
    expect(allowed('DOM.setFileInputFiles', { files: [`${UPLOADS}\\report.pdf`] }, none)).toBe(false);
    expect(allowed('DOM.setFileInputFiles', { files: [] }, none)).toBe(true);
  });

  test('drag data carries no files', () => {
    expect(allowed('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [{ mimeType: 'text/plain', data: 'x' }], dragOperationsMask: 1 } })).toBe(true);
    expect(allowed('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: [], dragOperationsMask: 1 } })).toBe(true);
    expect(allowed('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: ['C:\\Windows\\win.ini'], dragOperationsMask: 1 } })).toBe(false);
    expect(allowed('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: 'C:\\Windows\\win.ini' } })).toBe(false);
  });
});

describe('parameters', () => {
  test('anything but a plain object is refused', () => {
    class Carrier {
      url = 'https://example.com/';
    }
    for (const params of [[], ['https://example.com/'], 'text', 7, true, null, new Carrier(), new Map(), () => ({})]) {
      expect(tabCommandRefusal('Page.enable', params, context), String(params)).toMatch(/is not available in an agent session/);
      expect(tabCommandRefusal('Page.navigate', params, context), String(params)).not.toBeNull();
    }
    expect(tabCommandRefusal('Page.enable', undefined, context)).toBeNull();
    expect(tabCommandRefusal('Page.enable', Object.create(null), context)).toBeNull();
  });

  test('the files that reach the page are the resolved ones that were checked', () => {
    const resolving: TabCommandContext = { ...context, canonical: (path) => path.replace('\\UPLOADS~1\\', '\\uploads\\') };
    const short = 'C:\\data\\platform\\sessions\\s1\\uploads\\UPLOADS~1\\a.txt';
    expect(forwardedTabParams('DOM.setFileInputFiles', { files: [short], nodeId: 4 }, resolving)).toEqual({ files: [`${UPLOADS}\\uploads\\a.txt`], nodeId: 4 });
    expect(forwardedTabParams('DOM.setFileInputFiles', { files: [] }, resolving)).toEqual({ files: [] });
    // A path that stops passing between the check and the forwarding is not sent on.
    expect(() => forwardedTabParams('DOM.setFileInputFiles', { files: ['C:\\Windows\\win.ini'] }, resolving)).toThrow(/is not available/);
    const other = { expression: '1' };
    expect(forwardedTabParams('Runtime.evaluate', other, resolving)).toBe(other);
    expect(forwardedTabParams('Page.enable', undefined, resolving)).toBeUndefined();
  });
});

describe('keys', () => {
  test('typing goes through, a key carrying editing commands does not', () => {
    expect(allowed('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a' })).toBe(true);
    expect(allowed('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', modifiers: 2, commands: [] })).toBe(true);
    expect(allowed('Input.insertText', { text: 'hello' })).toBe(true);
    for (const commands of [['paste'], ['copy'], ['cut'], ['selectAll', 'copy'], 'paste', { 0: 'paste' }, null]) {
      expect(allowed('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', commands }), JSON.stringify(commands)).toBe(false);
    }
  });
});

describe('key combinations that reach the clipboard', () => {
  const ALT = 1;
  const CTRL = 2;
  const META = 4;
  const SHIFT = 8;
  const TYPES = ['keyDown', 'rawKeyDown', 'char', 'keyUp'];
  const key = (params: Record<string, unknown>) => tabCommandRefusal('Input.dispatchKeyEvent', params, context);

  test('paste, copy and cut are refused for every type of key event, with a pointer to insertText', () => {
    for (const type of TYPES) {
      for (const params of [
        { key: 'v', modifiers: CTRL },
        { key: 'V', modifiers: CTRL | SHIFT },
        { key: 'v', modifiers: META },
        { key: 'v', modifiers: META | SHIFT },
        { key: 'v', modifiers: CTRL | META },
        { key: 'c', modifiers: CTRL },
        { key: 'C', modifiers: META },
        { key: 'x', modifiers: CTRL },
        { key: 'X', modifiers: META | SHIFT },
        { key: 'Insert', modifiers: SHIFT },
        { key: 'Insert', modifiers: CTRL },
        { key: 'Delete', modifiers: SHIFT },
      ]) {
        const refused = key({ type, ...params });
        expect(refused, JSON.stringify({ type, ...params })).toMatch(/is not available in an agent session/);
        expect(refused).toMatch(/use Input\.insertText/);
      }
    }
  });

  test('the key is recognised by any field that can name it', () => {
    for (const params of [
      { code: 'KeyV', modifiers: CTRL },
      { windowsVirtualKeyCode: 86, modifiers: CTRL },
      { nativeVirtualKeyCode: 86, modifiers: META },
      { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 86, modifiers: CTRL },
      { key: 'a', code: 'KeyV', windowsVirtualKeyCode: 65, modifiers: CTRL },
      { key: 'ж', code: 'KeyC', modifiers: CTRL },
      { windowsVirtualKeyCode: 88, modifiers: META },
      { code: 'Insert', modifiers: SHIFT },
      { windowsVirtualKeyCode: 45, modifiers: SHIFT },
      { key: '0', code: 'Numpad0', windowsVirtualKeyCode: 45, modifiers: SHIFT },
      { windowsVirtualKeyCode: 46, modifiers: SHIFT },
      { key: 'v', modifiers: '2' },
      { key: 'v', modifiers: 2.5 },
    ]) {
      expect(key({ type: 'rawKeyDown', ...params }), JSON.stringify(params)).not.toBeNull();
    }
  });

  test('typing and every other combination go through', () => {
    for (const params of [
      { key: 'v', text: 'v' },
      { key: 'V', text: 'V', modifiers: SHIFT },
      { key: 'c' },
      { key: 'X', modifiers: SHIFT },
      { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: CTRL },
      { key: 'z', modifiers: CTRL },
      { key: 'Z', modifiers: CTRL | SHIFT },
      { key: 'Enter', modifiers: CTRL },
      { key: 'ArrowLeft', modifiers: CTRL | SHIFT },
      { key: 'Backspace', modifiers: CTRL },
      { key: 'Delete' },
      { key: 'Delete', modifiers: CTRL },
      { key: 'Insert' },
      { key: 'Tab', modifiers: SHIFT },
      { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: CTRL },
      { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: SHIFT },
      // AltGr on several layouts: a character, not a clipboard command.
      { key: 'ć', code: 'KeyC', modifiers: CTRL | ALT },
      { key: '@', code: 'KeyV', modifiers: CTRL | ALT },
    ]) {
      for (const type of TYPES) expect(key({ type, ...params }), JSON.stringify({ type, ...params })).toBeNull();
    }
    expect(allowed('Input.insertText', { text: 'pasted by the client itself' })).toBe(true);
  });
});

describe('where downloads of a session go', () => {
  const session = { workDir: 'C:\\data\\platform\\sessions\\s1', sessionId: 's1' };
  const same = (path: string) => path;
  const ok = (directory: unknown, canonical = same) => sessionDownloadDirAllowed(directory, session, 'win32', canonical);

  test('its own directories are taken', () => {
    expect(ok('C:\\data\\platform\\sessions\\s1\\downloads')).toBe(true);
    expect(ok('C:\\data\\platform\\downloads\\s1')).toBe(true);
    expect(ok('c:\\DATA\\platform\\downloads\\S1\\sub')).toBe(true);
    expect(ok('C:\\data\\platform\\volumes\\vol_1')).toBe(true);
  });

  test('anything else is not, inside the data of the platform or outside', () => {
    for (const directory of [
      'C:\\data\\platform',
      'C:\\data\\platform\\sessions\\s1',
      'C:\\data\\platform\\sessions\\s2\\downloads',
      'C:\\data\\platform\\downloads',
      'C:\\data\\platform\\downloads\\s2',
      'C:\\data\\platform\\downloads\\s1-other',
      'C:\\data\\platform\\volumes',
      'C:\\data\\platform\\volumes\\vol_1\\..\\..\\profiles',
      'C:\\data\\platform\\volumes\\vol_1\\deep',
      'C:\\data\\platform\\profiles\\p1',
      'C:\\data\\platform\\sessions\\s1\\..\\s2\\downloads',
      'C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
      '\\\\server\\share',
      'downloads',
      '',
      undefined,
      7,
    ]) {
      expect(ok(directory), String(directory)).toBe(false);
    }
  });

  test('a link does not lead out of them', () => {
    const linked = (path: string) => (path.endsWith('\\link') ? 'C:\\Users\\me\\Desktop' : path);
    expect(ok('C:\\data\\platform\\downloads\\s1\\link', linked)).toBe(false);
    expect(ok('C:\\data\\platform\\sessions\\s1\\link', linked)).toBe(false);
    expect(ok('C:\\data\\platform\\volumes\\link', linked)).toBe(false);
    expect(ok('C:\\data\\platform\\downloads\\s1\\plain', linked)).toBe(true);
  });
});

describe('streams', () => {
  test('only a stream returned by a print of this client can be read', () => {
    expect(streamHandleOf('Page.printToPDF', { stream: '12' })).toBe('12');
    expect(streamHandleOf('Page.printToPDF', { data: 'JVBERi0=' })).toBeNull();
    expect(streamHandleOf('Tracing.end', { stream: '12' })).toBeNull();
    expect(streamHandleOf('Page.printToPDF', { stream: 'blob:https://example.com/1' })).toBeNull();
    const own: TabCommandContext = { ...context, streams: new Set(['12']) };
    expect(allowed('IO.read', { handle: '12' }, own)).toBe(true);
    expect(allowed('IO.close', { handle: '12' }, own)).toBe(true);
    expect(allowed('IO.read', { handle: '13' }, own)).toBe(false);
    expect(allowed('IO.read', { handle: 'blob:https://example.com/1' }, own)).toBe(false);
    expect(allowed('IO.resolveBlob', { objectId: '1' }, own)).toBe(false);
    expect(allowed('IO.read', { handle: '12' })).toBe(false);
  });
});
