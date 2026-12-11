import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_NAVIGATION_SCHEMES, REST_NAVIGATION_SCHEMES, assertNavigableUrl, checkNavigationUrl } from '../engine/navigation-policy.js';
import {
  POLICY_ERROR_CODE,
  REFUSED_DOMAIN_NAMES,
  RESTRICTED_METHODS,
  applyCdpPolicy,
  isReservedDeviceName,
  resolveSessionFile,
  type CdpPolicyContext,
} from './cdp-policy.js';

let root: string;
let context: CdpPolicyContext;
let outsideFile: string;
let uploaded: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'bonnie-policy-'));
  const work = path.join(root, 'session');
  for (const dir of ['uploads', 'agent-files/nested', 'user-data']) mkdirSync(path.join(work, dir), { recursive: true });
  mkdirSync(path.join(root, 'downloads'), { recursive: true });
  mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
  uploaded = path.join(work, 'uploads', 'report.pdf');
  writeFileSync(uploaded, 'pdf');
  writeFileSync(path.join(work, 'agent-files', 'nested', 'data.csv'), 'a,b');
  writeFileSync(path.join(root, 'downloads', 'fetched.zip'), 'zip');
  writeFileSync(path.join(work, 'user-data', 'Cookies'), 'state');
  outsideFile = path.join(root, 'elsewhere', 'private.txt');
  writeFileSync(outsideFile, 'private');
  // A link inside the upload directory that points out of it.
  symlinkSync(path.join(root, 'elsewhere'), path.join(work, 'uploads', 'linked'), 'junction');
  context = {
    downloadsDir: path.join(root, 'downloads'),
    fileRoots: {
      uploads: path.join(work, 'uploads'),
      'agent-files': path.join(work, 'agent-files'),
      downloads: path.join(root, 'downloads'),
    },
  };
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const real = (file: string): string => realpathSync.native(file);

function forwarded(message: Record<string, unknown>): Record<string, any> {
  const decision = applyCdpPolicy(JSON.stringify(message), context);
  expect(decision.action, JSON.stringify(decision)).toBe('forward');
  return JSON.parse(decision.action === 'forward' ? decision.message : '{}') as Record<string, any>;
}

function rejected(message: Record<string, unknown> | string): Record<string, any> {
  const decision = applyCdpPolicy(typeof message === 'string' ? message : JSON.stringify(message), context);
  expect(decision.action, JSON.stringify(decision)).toBe('reject');
  return JSON.parse(decision.action === 'reject' ? decision.reply : '{}') as Record<string, any>;
}

describe('files a protocol client may name', () => {
  it('resolves session-relative and absolute paths inside the session directories', () => {
    const roots = context.fileRoots;
    expect(resolveSessionFile('uploads/report.pdf', roots)).toBe(real(uploaded));
    expect(resolveSessionFile('uploads\\report.pdf', roots)).toBe(real(uploaded));
    expect(resolveSessionFile('report.pdf', roots)).toBe(real(uploaded));
    expect(resolveSessionFile('./uploads/./report.pdf', roots)).toBe(real(uploaded));
    expect(resolveSessionFile(uploaded, roots)).toBe(real(uploaded));
    expect(resolveSessionFile('agent-files/nested/data.csv', roots)).toBe(real(path.join(roots['agent-files'] as string, 'nested', 'data.csv')));
    expect(resolveSessionFile('downloads/fetched.zip', roots)).toBe(real(path.join(context.downloadsDir, 'fetched.zip')));
    // A directory of the session can be named too (directory uploads).
    expect(resolveSessionFile('agent-files/nested', roots)).toBe(real(path.join(roots['agent-files'] as string, 'nested')));
  });

  it.runIf(process.platform === 'win32')('compares paths without regard to case on Windows', () => {
    expect(resolveSessionFile(uploaded.toUpperCase(), context.fileRoots)).toBe(real(uploaded));
  });

  it('refuses everything that is not a file of the session', () => {
    const roots = context.fileRoots;
    const work = path.dirname(roots['uploads'] as string);
    const refused: unknown[] = [
      outsideFile,
      path.join(work, 'user-data', 'Cookies'),
      'user-data/Cookies',
      '../user-data/Cookies',
      'uploads/../user-data/Cookies',
      'uploads/../../elsewhere/private.txt',
      `${roots['uploads'] as string}${path.sep}..${path.sep}..${path.sep}elsewhere${path.sep}private.txt`,
      // Through a link that leaves the directory.
      'uploads/linked/private.txt',
      path.join(roots['uploads'] as string, 'linked', 'private.txt'),
      // The directories themselves, and files that do not exist.
      'uploads',
      roots['uploads'],
      'uploads/missing.pdf',
      // Other roots of the machine, by any spelling.
      '\\\\127.0.0.1\\share\\file.txt',
      '//127.0.0.1/share/file.txt',
      `\\\\?\\${uploaded}`,
      'C:report.pdf',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'file:///C:/Windows/win.ini',
      `${uploaded}\0.txt`,
      '',
      7,
      null,
      ['uploads/report.pdf'],
    ];
    for (const input of refused) expect(resolveSessionFile(input, roots), String(input)).toBeNull();
  });

  it('checks the files of file inputs, file choosers and drags, and forwards their real paths', () => {
    expect(forwarded({ id: 1, method: 'DOM.setFileInputFiles', params: { nodeId: 4, files: ['uploads/report.pdf', 'downloads/fetched.zip'] } })).toEqual({
      id: 1,
      method: 'DOM.setFileInputFiles',
      params: { nodeId: 4, files: [real(uploaded), real(path.join(context.downloadsDir, 'fetched.zip'))] },
    });
    expect(forwarded({ id: 2, method: 'Page.handleFileChooser', params: { action: 'accept', files: [uploaded] } })['params'].files).toEqual([real(uploaded)]);
    expect(forwarded({ id: 3, method: 'Page.handleFileChooser', params: { action: 'cancel' } })['params']).toEqual({ action: 'cancel' });
    expect(forwarded({ id: 4, method: 'Page.setInterceptFileChooserDialog', params: { enabled: true } })['params']).toEqual({ enabled: true });
    const drag = { type: 'drop', x: 1, y: 2, data: { items: [{ mimeType: 'text/plain', data: 'x' }], files: ['report.pdf'], dragOperationsMask: 1 } };
    expect(forwarded({ id: 5, method: 'Input.dispatchDragEvent', params: drag })['params'].data.files).toEqual([real(uploaded)]);
    const plainDrag = { type: 'dragOver', x: 1, y: 2, data: { items: [], dragOperationsMask: 1 } };
    expect(forwarded({ id: 6, method: 'Input.dispatchDragEvent', params: plainDrag })['params']).toEqual(plainDrag);

    for (const message of [
      { id: 7, method: 'DOM.setFileInputFiles', params: { nodeId: 4, files: [outsideFile] } },
      { id: 7, method: 'DOM.setFileInputFiles', params: { nodeId: 4, files: ['uploads/report.pdf', 'uploads/linked/private.txt'] } },
      { id: 7, method: 'DOM.setFileInputFiles', params: { nodeId: 4, files: 'uploads/report.pdf' } },
      { id: 7, method: 'DOM.setFileInputFiles', params: { nodeId: 4 } },
      { id: 7, method: 'DOM.setFileInputFiles' },
      { id: 7, method: 'Page.handleFileChooser', params: { action: 'accept', files: [outsideFile] } },
      { id: 7, method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 0, y: 0, data: { items: [], files: [outsideFile] } } },
    ]) {
      const reply = rejected(message);
      expect(reply['id']).toBe(7);
      expect(reply['error'].code).toBe(POLICY_ERROR_CODE);
      // The refusal names no location on the host.
      expect(JSON.stringify(reply)).not.toContain(JSON.stringify(root).slice(1, -1));
    }
  });
});

describe('downloads of a protocol client', () => {
  it.each(['Browser.setDownloadBehavior', 'Page.setDownloadBehavior'])('%s always saves into the session directory', (method) => {
    for (const behavior of ['allow', 'allowAndName']) {
      for (const downloadPath of [path.join(root, 'elsewhere'), 'C:\\Users\\Public', '..', undefined]) {
        const params = { behavior, eventsEnabled: true, browserContextId: 'ctx', ...(downloadPath === undefined ? {} : { downloadPath }) };
        expect(forwarded({ id: 1, method, params })['params']).toEqual({ behavior, eventsEnabled: true, browserContextId: 'ctx', downloadPath: context.downloadsDir });
      }
    }
    expect(forwarded({ id: 1, method, params: { behavior: 'deny', downloadPath: path.join(root, 'elsewhere') } })['params']).toEqual({ behavior: 'deny' });
    // The browser's own default would save outside the session, so it is never restored.
    for (const params of [{ behavior: 'default' }, { behavior: 'default', downloadPath: path.join(root, 'elsewhere'), eventsEnabled: false }]) {
      const sent = forwarded({ id: 1, method, params })['params'];
      expect(sent.behavior).toBe('allow');
      expect(sent.downloadPath).toBe(context.downloadsDir);
    }
    expect(rejected({ id: 9, method, params: 'allow' })['error'].code).toBe(POLICY_ERROR_CODE);
  });
});

describe('addresses a session may be sent to', () => {
  const WEB = ['https://example.com/a?b=c#d', 'http://127.0.0.1:8080/', 'about:blank', 'about:srcdoc', 'ABOUT:BLANK', 'data:text/html,<p>hi</p>', 'blob:https://example.com/0b6c', 'javascript:void 0', 'chrome-extension://abcdefghijklmnop/popup.html'];
  const NOT_WEB = [
    'file:///C:/Windows/win.ini',
    'file:///etc/passwd',
    'FILE:///etc/passwd',
    ' file:///etc/passwd',
    'fi\tle:///etc/passwd',
    'file:\\\\server\\share\\x',
    'chrome://version',
    'chrome://settings/downloads',
    'chrome-untrusted://terminal/',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com/',
    'view-source:file:///etc/passwd',
    'edge://version',
    'about:version',
    'about:flags',
    'about://settings',
    'filesystem:file:///temporary/x',
    'C:\\Windows\\win.ini',
    '/etc/passwd',
    '\\\\server\\share\\x',
    'ms-settings:privacy',
    'mailto:someone@example.com',
    'ftp://example.com/x',
    'not a url',
    '',
  ];

  it('accepts web content and refuses local files, browser pages and addresses of other applications', () => {
    for (const url of WEB) expect(checkNavigationUrl(url, PROTOCOL_NAVIGATION_SCHEMES).ok, url).toBe(true);
    for (const url of NOT_WEB) {
      expect(checkNavigationUrl(url, PROTOCOL_NAVIGATION_SCHEMES).ok, url).toBe(false);
      expect(checkNavigationUrl(url).ok, url).toBe(false);
    }
    for (const value of [undefined, null, 5, ['https://example.com/'], { href: 'https://example.com/' }]) expect(checkNavigationUrl(value).ok).toBe(false);
    expect(checkNavigationUrl('HTTPS://Example.com')).toEqual({ ok: true, url: 'https://example.com/' });
    expect(checkNavigationUrl('data:text/html,<p> a b </p>')).toEqual({ ok: true, url: 'data:text/html,<p> a b </p>' });
    expect(PROTOCOL_NAVIGATION_SCHEMES).not.toContain('file:');
  });

  it('holds everything but the protocol to a narrower list, which is the one used when none is named', () => {
    expect(assertNavigableUrl('https://example.com', REST_NAVIGATION_SCHEMES)).toBe('https://example.com/');
    expect(assertNavigableUrl('about:blank', REST_NAVIGATION_SCHEMES)).toBe('about:blank');
    expect(assertNavigableUrl('https://example.com')).toBe('https://example.com/');
    expect(assertNavigableUrl('data:text/html,<p>x</p>')).toBe('data:text/html,<p>x</p>');
    for (const url of ['about:version', 'javascript:alert(1)', 'chrome-extension://abc/x.html', 'blob:https://example.com/0b6c', 'file:///etc/passwd', 'chrome://version']) {
      expect(() => assertNavigableUrl(url, REST_NAVIGATION_SCHEMES), url).toThrow();
      expect(() => assertNavigableUrl(url), url).toThrow();
      expect(checkNavigationUrl(url).ok, url).toBe(false);
    }
    // The wider list has to be asked for by name.
    for (const url of ['javascript:void 0', 'chrome-extension://abcdefghijklmnop/popup.html', 'blob:https://example.com/0b6c']) {
      expect(checkNavigationUrl(url, PROTOCOL_NAVIGATION_SCHEMES).ok, url).toBe(true);
    }
    expect([...REST_NAVIGATION_SCHEMES].sort()).toEqual(['about:', 'data:', 'http:', 'https:']);
  });

  it.each(['Page.navigate', 'Target.createTarget', 'Network.loadNetworkResource'])('%s takes web addresses only', (method) => {
    for (const url of WEB) expect(forwarded({ id: 1, method, params: { url, frameId: 'F' } })['params'].frameId, url).toBe('F');
    for (const url of NOT_WEB.filter((entry) => entry !== '' || method !== 'Target.createTarget')) {
      const reply = rejected({ id: 3, method, params: { url }, sessionId: 'CHILD' });
      expect(reply, url).toMatchObject({ id: 3, sessionId: 'CHILD', error: { code: POLICY_ERROR_CODE } });
    }
    expect(rejected({ id: 3, method, params: {} })['id']).toBe(3);
    expect(rejected({ id: 3, method })['id']).toBe(3);
  });

  it('lets a new page start blank, and a paused request continue with or without another web address', () => {
    expect(forwarded({ id: 1, method: 'Target.createTarget', params: { url: '' } })['params']).toEqual({ url: '' });
    expect(forwarded({ id: 1, method: 'Fetch.continueRequest', params: { requestId: 'r' } })['params']).toEqual({ requestId: 'r' });
    expect(forwarded({ id: 1, method: 'Fetch.continueRequest', params: { requestId: 'r', url: 'https://example.com/x' } })['params'].url).toBe('https://example.com/x');
    for (const method of ['Fetch.continueRequest', 'Network.continueInterceptedRequest']) {
      expect(rejected({ id: 2, method, params: { requestId: 'r', interceptionId: 'i', url: 'file:///etc/passwd' } })['error'].code).toBe(POLICY_ERROR_CODE);
    }
  });
});

describe('the method policy as a whole', () => {
  it('forwards everything it does not restrict exactly as it was meant', () => {
    const messages = [
      { id: 1, method: 'Browser.getVersion' },
      { id: 2, method: 'Browser.close' },
      { id: 3, method: 'Runtime.evaluate', params: { expression: "location.href = 'file:///etc/passwd'", awaitPromise: true }, sessionId: 'S' },
      { id: 4, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: true } },
      { id: 5, method: 'Page.setDocumentContent', params: { frameId: 'F', html: '<a href="file:///x">x</a>' } },
      { id: 6, method: 'Page.createIsolatedWorld', params: { frameId: 'F', worldName: 'w' } },
      { id: 7, method: 'Browser.grantPermissions', params: { permissions: ['geolocation'] } },
      { id: 8, method: 'Tracing.start', params: { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: ['*'] } } },
      { id: 9, method: 'IO.read', params: { handle: '1' } },
      { id: 10, method: 'Page.getResourceContent', params: { frameId: 'F', url: 'https://example.com/' } },
      { id: 11, method: 'Browser.getWindowForTarget', params: { targetId: 'T' } },
      { id: 14, method: 'Browser.getVersion' },
      { id: 15, method: 'Target.getBrowserContexts' },
      { id: 16, method: 'Target.setDiscoverTargets', params: { discover: true } },
      // Names that merely resemble a refused domain are not refused.
      { id: 17, method: 'CastLike.enable' },
      { id: 18, method: 'SystemInfoX.getInfo' },
      { id: 12, method: 'Page.printToPDF', params: { transferMode: 'ReturnAsStream' } },
      { id: 13, method: 'Input.insertText', params: { text: 'C:\\Windows\\win.ini file:///etc/passwd' } },
    ];
    for (const message of messages) expect(forwarded(message)).toEqual(message);
  });

  it('refuses the methods that reach outside the session', () => {
    for (const method of ['Target.exposeDevToolsProtocol', 'Target.setRemoteLocations', 'Extensions.loadUnpacked']) {
      const reply = rejected({ id: 21, method, params: { targetId: 'T', path: uploaded, locations: [] }, sessionId: 'S' });
      expect(reply).toMatchObject({ id: 21, sessionId: 'S', error: { code: POLICY_ERROR_CODE } });
      expect(reply['error'].message).toContain(method);
    }
    for (const method of ['Browser.setDownloadBehavior', 'DOM.setFileInputFiles', 'Page.navigate', 'Target.createTarget', 'Target.sendMessageToTarget', 'Target.exposeDevToolsProtocol']) {
      expect(RESTRICTED_METHODS).toContain(method);
    }
  });

  it('refuses the domains that act on the host or on other devices, whatever the method', () => {
    expect([...REFUSED_DOMAIN_NAMES].sort()).toEqual(['Cast', 'PWA', 'SystemInfo', 'Tethering']);
    const methods = [
      'PWA.launch',
      'PWA.install',
      'PWA.openCurrentPageInApp',
      'PWA.launchFilesInApp',
      'PWA.aMethodAddedLater',
      'Tethering.bind',
      'Tethering.unbind',
      'Cast.enable',
      'Cast.startDesktopMirroring',
      'Cast.setSinkToUse',
      'SystemInfo.getInfo',
      'SystemInfo.getProcessInfo',
      'SystemInfo.getFeatureState',
      'Browser.getBrowserCommandLine',
    ];
    for (const method of methods) {
      const reply = rejected({ id: 40, method, params: { port: 9222, manifestId: 'x', files: [uploaded] }, sessionId: 'S' });
      expect(reply, method).toMatchObject({ id: 40, sessionId: 'S', error: { code: POLICY_ERROR_CODE } });
      expect(reply['error'].message, method).toContain(`${method} is not available through the gateway`);
      // The same inside the legacy envelope.
      const wrapped = rejected({ id: 41, method: 'Target.sendMessageToTarget', params: { message: JSON.stringify({ id: 1, method }) } });
      expect(wrapped, method).toMatchObject({ id: 41, error: { code: POLICY_ERROR_CODE } });
    }
    expect(RESTRICTED_METHODS).toContain('Browser.getBrowserCommandLine');
  });

  it('never looks up a name that Windows reserves for a device', () => {
    const reserved = ['CON', 'con', 'PRN', 'AUX', 'NUL', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9', 'COM0', 'LPT0', 'COM¹', 'LPT³', 'CONIN$', 'CONOUT$', 'NUL.txt', 'con.tar.gz', 'aux.', 'NUL ', 'prn .log', 'COM1:', 'nul:stream'];
    for (const name of reserved) expect(isReservedDeviceName(name), name).toBe(true);
    const ordinary = ['console.log', 'null.txt', 'nul1', 'com10', 'COM', 'LPT', 'lpt12.txt', 'auxiliary', 'report.con', 'my-nul', 'uploads', 'a.nul.txt', ''];
    for (const name of ordinary) expect(isReservedDeviceName(name), name).toBe(false);
  });

  it.runIf(process.platform === 'win32')('refuses a path with a device name in any position, before the file system is consulted', () => {
    const roots = context.fileRoots;
    const uploads = roots['uploads'] as string;
    for (const input of ['NUL', 'uploads/NUL', 'uploads\\con.txt', 'uploads/sub/COM1', 'aux/report.pdf', path.join(uploads, 'NUL'), path.join(uploads, 'LPT1.pdf'), `${uploads}\\nul .txt`, 'C:NUL']) {
      expect(resolveSessionFile(input, roots), input).toBeNull();
    }
    expect(rejected({ id: 9, method: 'DOM.setFileInputFiles', params: { files: ['uploads/NUL'] } })['error'].code).toBe(POLICY_ERROR_CODE);
    // A file that merely contains such a name is an ordinary file.
    expect(resolveSessionFile('uploads/report.pdf', roots)).toBe(real(uploaded));
  });

  it('applies to messages addressed to a child session', () => {
    expect(rejected({ id: 5, method: 'Page.navigate', params: { url: 'file:///etc/passwd' }, sessionId: 'CHILD-1' })).toMatchObject({ id: 5, sessionId: 'CHILD-1' });
    expect(rejected({ id: 6, method: 'DOM.setFileInputFiles', params: { files: [outsideFile] }, sessionId: 'CHILD-1' })).toMatchObject({ id: 6, sessionId: 'CHILD-1' });
    expect(forwarded({ id: 7, method: 'Page.navigate', params: { url: 'https://example.com/' }, sessionId: 'CHILD-1' })['sessionId']).toBe('CHILD-1');
  });

  it('holds a message wrapped in Target.sendMessageToTarget to the same policy', () => {
    const wrap = (inner: unknown, id = 30): Record<string, unknown> => ({
      id,
      method: 'Target.sendMessageToTarget',
      params: { sessionId: 'LEGACY', message: typeof inner === 'string' ? inner : JSON.stringify(inner) },
    });
    const fine = forwarded(wrap({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } }));
    expect(JSON.parse(fine['params'].message)).toEqual({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } });
    const rewritten = forwarded(wrap({ id: 2, method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: 'C:\\Users\\Public' } }));
    expect(JSON.parse(rewritten['params'].message).params.downloadPath).toBe(context.downloadsDir);
    const files = forwarded(wrap({ id: 3, method: 'DOM.setFileInputFiles', params: { files: ['report.pdf'] } }));
    expect(JSON.parse(files['params'].message).params.files).toEqual([real(uploaded)]);

    for (const inner of [
      { id: 4, method: 'Page.navigate', params: { url: 'file:///etc/passwd' } },
      { id: 4, method: 'DOM.setFileInputFiles', params: { files: [outsideFile] } },
      { id: 4, method: 'Target.exposeDevToolsProtocol', params: { targetId: 'T' } },
      // One envelope inside another.
      wrap({ id: 4, method: 'Page.navigate', params: { url: 'chrome://version' } }, 4),
      'not json',
      '[1,2]',
      '{"id":4}',
    ]) {
      expect(rejected(wrap(inner))).toMatchObject({ id: 30, error: { code: POLICY_ERROR_CODE } });
    }
    expect(rejected({ id: 31, method: 'Target.sendMessageToTarget', params: { message: { method: 'Page.navigate' } } })['id']).toBe(31);
    // Envelopes cannot be nested without end.
    let nested: unknown = { id: 1, method: 'Browser.getVersion' };
    for (let depth = 0; depth < 8; depth += 1) nested = wrap(nested);
    expect(rejected(nested as Record<string, unknown>)['error'].message).toContain('nested too deeply');
  });

  it('judges the message the browser will read, whatever its spelling', () => {
    // Escaped characters in the method name, and a method named twice.
    const escaped = '{"id":1,"method":"Page.\\u006eavigate","params":{"url":"file:///etc/passwd"}}';
    expect(rejected(escaped)).toMatchObject({ id: 1, error: { code: POLICY_ERROR_CODE } });
    const twice = '{"id":2,"method":"Browser.getVersion","method":"Page.navigate","params":{"url":"file:///etc/passwd"}}';
    expect(rejected(twice)['id']).toBe(2);
    const twiceOther = '{"id":3,"method":"Page.navigate","params":{"url":"file:///etc/passwd"},"method":"Browser.getVersion"}';
    const decision = applyCdpPolicy(twiceOther, context);
    // What is forwarded is the one reading that was checked, with nothing left over.
    expect(decision).toEqual({ action: 'forward', message: '{"id":3,"method":"Browser.getVersion","params":{"url":"file:///etc/passwd"}}' });
    const twoParams = '{"id":4,"method":"Page.navigate","params":{"url":"https://example.com/"},"params":{"url":"file:///etc/passwd"}}';
    expect(rejected(twoParams)['id']).toBe(4);
  });

  it('answers what is not a protocol message with a protocol error and forwards nothing', () => {
    for (const raw of ['', 'not json', '[]', '"text"', '7', 'null', '{"id":1,"method":"Page.navigate"']) {
      expect(rejected(raw)).toEqual({ error: { code: -32700, message: 'Message must be a valid JSON' } });
    }
    // A refusal for a message without a usable id still names no id.
    expect(rejected({ method: 'Page.navigate', params: { url: 'file:///x' } })['id']).toBeUndefined();
  });
});
