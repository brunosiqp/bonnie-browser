import { describe, expect, test } from 'vitest';
import {
  POPUP_MIN_HEIGHT,
  POPUP_MIN_WIDTH,
  clampPopupBounds,
  formatOrigin,
  isCertificateError,
  originParts,
  pageSecurity,
  parsePopupFeatures,
  popupDisplay,
  popupSecurity,
  popupWindowTitle,
  truncateHostLeft,
} from './popup';

describe('pageSecurity', () => {
  test('classifies addresses the way the address field does', () => {
    expect(pageSecurity('https://example.com/a')).toBe('secure');
    expect(pageSecurity('http://example.com/')).toBe('insecure');
    expect(pageSecurity('http://127.0.0.1:8080/')).toBe('local');
    expect(pageSecurity('http://localhost/')).toBe('local');
    expect(pageSecurity('file:///C:/a.html')).toBe('local');
    expect(pageSecurity('bonnie://settings/')).toBe('internal');
    expect(pageSecurity('data:text/html,hi')).toBe('insecure');
  });

  test('a blank document is never presented as a browser page', () => {
    for (const url of ['about:blank', 'about:srcdoc', 'about:blank#x', 'ABOUT:blank', '']) {
      expect(pageSecurity(url), url).toBe('neutral');
    }
    expect(pageSecurity(' BONNIE://settings/')).toBe('internal');
  });

  test('local means the exact host, not a name that starts like one', () => {
    for (const url of ['http://localhost:3000/', 'http://app.localhost/', 'http://127.0.0.1/', 'http://127.3.2.1:8080/', 'http://[::1]:9000/']) {
      expect(pageSecurity(url), url).toBe('local');
    }
    for (const url of [
      'http://localhost.example.com/',
      'http://localhost.evil.example:8080/',
      'http://127.0.0.1.example.com/',
      'http://127.evil.example/',
      'http://localhost@example.com/',
      'http://localhostx/',
    ]) {
      expect(pageSecurity(url), url).toBe('insecure');
    }
  });
});

describe('popupDisplay', () => {
  test('a document with an address shows that address', () => {
    expect(popupDisplay('https://example.com/a', 'https://opener.example', null)).toEqual({ scheme: 'https://', host: 'example.com', port: '', security: 'secure' });
    expect(popupDisplay('https://example.com/a', null, -202).security).toBe('certificate-error');
  });

  test('a blank document shows the origin that owns it, with the neutral indicator', () => {
    for (const url of ['about:blank', 'about:srcdoc', '']) {
      expect(popupDisplay(url, 'https://opener.example', null), url).toEqual({ scheme: 'https://', host: 'opener.example', port: '', security: 'neutral' });
    }
    expect(popupDisplay('about:blank', 'http://127.0.0.1:4310', null)).toEqual({ scheme: 'http://', host: '127.0.0.1', port: ':4310', security: 'neutral' });
  });

  test('a blank document without a usable owner shows about:blank, still neutral', () => {
    for (const owner of [null, 'null', '', 'bonnie://settings', 'file://', 'not an origin']) {
      const shown = popupDisplay('about:blank', owner, null);
      expect(formatOrigin(shown), String(owner)).toBe('about:blank');
      expect(shown.security).toBe('neutral');
    }
    expect(formatOrigin(popupDisplay('', null, null))).toBe('about:blank');
  });
});

describe('popupWindowTitle', () => {
  test('puts the origin in front of the title of the page', () => {
    expect(popupWindowTitle('https://example.com', 'Sign in')).toBe('https://example.com — Sign in');
    expect(popupWindowTitle('https://example.com', 'Bonnie — Settings')).toBe('https://example.com — Bonnie — Settings');
  });

  test('falls back to the origin alone', () => {
    expect(popupWindowTitle('https://example.com', '')).toBe('https://example.com');
    expect(popupWindowTitle('https://example.com', '   ')).toBe('https://example.com');
    expect(popupWindowTitle('https://example.com', 'https://example.com')).toBe('https://example.com');
    expect(popupWindowTitle('', '')).toBe('Bonnie');
  });

  test('flattens control and direction characters and limits the length', () => {
    expect(popupWindowTitle('https://example.com', 'a\n\tb‮c')).toBe('https://example.com — a b c');
    expect(popupWindowTitle('https://example.com', 'x'.repeat(500)).length).toBe('https://example.com — '.length + 120);
  });
});

describe('originParts', () => {
  test('keeps scheme, host and a non-default port only', () => {
    expect(originParts('https://accounts.example.com/signin?next=/#x')).toEqual({ scheme: 'https://', host: 'accounts.example.com', port: '' });
    expect(originParts('http://127.0.0.1:4310/popup')).toEqual({ scheme: 'http://', host: '127.0.0.1', port: ':4310' });
    expect(originParts('https://example.com:443/')).toEqual({ scheme: 'https://', host: 'example.com', port: '' });
  });

  test('never shows user-info that imitates another host', () => {
    const parts = originParts('https://accounts.google.com@evil.example/login');
    expect(parts.host).toBe('evil.example');
    expect(formatOrigin(parts)).toBe('https://evil.example');
  });

  test('shows international names in punycode', () => {
    expect(originParts('https://аррӏе.com/').host).toMatch(/^xn--/);
    expect(originParts('https://bücher.example/').host).toBe('xn--bcher-kva.example');
  });

  test('handles addresses without a host', () => {
    expect(formatOrigin(originParts(''))).toBe('about:blank');
    expect(formatOrigin(originParts('about:blank'))).toBe('about:blank');
    expect(formatOrigin(originParts('data:text/html,<h1>https://bank.example</h1>'))).toBe('data:');
    expect(formatOrigin(originParts('javascript:alert(1)'))).toBe('javascript:');
    expect(formatOrigin(originParts('blob:https://example.com/0b7d'))).toBe('blob:https://example.com');
    expect(formatOrigin(originParts('file:///C:/Users/me/My%20Page.html'))).toBe('file://My Page.html');
    expect(formatOrigin(originParts('bonnie://settings/'))).toBe('bonnie://settings');
  });
});

describe('truncateHostLeft', () => {
  test('leaves short hosts alone', () => {
    expect(truncateHostLeft('example.com', 20)).toBe('example.com');
    expect(truncateHostLeft('example.com', 11)).toBe('example.com');
  });

  test('cuts on the left so the end of the host stays visible', () => {
    const host = 'accounts.google.com.signin.session.attacker-site.example';
    const short = truncateHostLeft(host, 24);
    expect(short).toHaveLength(24);
    expect(short.startsWith('…')).toBe(true);
    expect(short.endsWith('attacker-site.example')).toBe(true);
    expect(short).not.toContain('accounts.google.com');
  });

  test('keeps the port after a shortened host', () => {
    const text = formatOrigin({ scheme: 'https://', host: 'a'.repeat(40) + '.example.com', port: ':8443' }, 16);
    expect(text).toBe('https://…aaa.example.com:8443');
  });

  test('never returns less than the marker and one character', () => {
    expect(truncateHostLeft('example.com', 0)).toBe('…m');
  });
});

describe('popupSecurity', () => {
  test('uses the address when the load succeeded', () => {
    expect(popupSecurity('https://example.com/', null)).toBe('secure');
    expect(popupSecurity('', null)).toBe('neutral');
  });

  test('a failed load never keeps the padlock', () => {
    expect(isCertificateError(-202)).toBe(true);
    expect(isCertificateError(-105)).toBe(false);
    expect(popupSecurity('https://example.com/', -202)).toBe('certificate-error');
    expect(popupSecurity('https://example.com/', -105)).toBe('error');
  });
});

describe('parsePopupFeatures', () => {
  test('reads size and position only', () => {
    expect(parsePopupFeatures('popup,width=400,height=300,left=10,top=20')).toEqual({ width: 400, height: 300, left: 10, top: 20 });
    expect(parsePopupFeatures('innerWidth=640, innerHeight=480, screenX=-5, screenY=7')).toEqual({ width: 640, height: 480, left: -5, top: 7 });
  });

  test('drops every feature that would hide or restyle the window', () => {
    const parsed = parsePopupFeatures(
      'popup,toolbar=no,location=no,menubar=no,status=no,titlebar=no,frame=false,transparent=true,kiosk=yes,fullscreen=1,alwaysOnTop=1,nodeIntegration=1,width=50,height=50,left=-5000',
    );
    expect(parsed).toEqual({ width: 50, height: 50, left: -5000 });
  });

  test('ignores values that are not numbers and keeps the first of duplicates', () => {
    expect(parsePopupFeatures('width=abc,height=,left=99999999,top=5,top=900')).toEqual({ top: 5 });
    expect(parsePopupFeatures('')).toEqual({});
  });
});

describe('clampPopupBounds', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };

  test('enforces the minimum size', () => {
    const bounds = clampPopupBounds({ x: 100, y: 100, width: 50, height: 50 }, workArea);
    expect(bounds).toEqual({ x: 100, y: 100, width: POPUP_MIN_WIDTH, height: POPUP_MIN_HEIGHT });
  });

  test('pulls an off-screen window back into the work area', () => {
    expect(clampPopupBounds({ x: -5000, y: -5000, width: 400, height: 300 }, workArea)).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    expect(clampPopupBounds({ x: 99999, y: 99999, width: 400, height: 300 }, workArea)).toEqual({ x: 1520, y: 740, width: 400, height: 300 });
  });

  test('never exceeds the work area', () => {
    expect(clampPopupBounds({ x: -10, y: -10, width: 9000, height: 9000 }, workArea)).toEqual(workArea);
  });

  test('centres a window without a position', () => {
    expect(clampPopupBounds({ width: 400, height: 300 }, workArea)).toEqual({ x: 760, y: 370, width: 400, height: 300 });
  });

  test('works on a display that does not start at the origin', () => {
    const second = { x: -1280, y: 200, width: 1280, height: 700 };
    const bounds = clampPopupBounds({ x: -5000, y: 0, width: 300, height: 100 }, second);
    expect(bounds).toEqual({ x: -1280, y: 200, width: POPUP_MIN_WIDTH, height: POPUP_MIN_HEIGHT });
  });

  test('survives a work area smaller than the minimum and bad numbers', () => {
    expect(clampPopupBounds({ x: 5, y: 5, width: 800, height: 800 }, { x: 0, y: 0, width: 200, height: 150 })).toEqual({ x: 0, y: 0, width: 200, height: 150 });
    expect(clampPopupBounds({ x: Number.NaN, y: Number.NaN, width: Number.NaN, height: Number.NaN }, workArea)).toEqual({
      x: 0,
      y: 0,
      width: POPUP_MIN_WIDTH,
      height: POPUP_MIN_HEIGHT,
    });
  });
});
