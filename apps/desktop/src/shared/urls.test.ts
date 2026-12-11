import { describe, expect, test } from 'vitest';
import { agentUrlAllowed, isInternalAddress, isLocalNetworkHost, isLoopbackHost, isLoopbackHttpUrl, pageOpenUrlAllowed, webUrlOrNull } from './urls';

describe('agentUrlAllowed', () => {
  test('allows the web, a blank page and self-contained documents', () => {
    for (const url of ['http://example.com/', 'https://example.com/a?b#c', 'about:blank', 'about:blank#top', 'data:text/html,<p>hi</p>', 'blob:https://example.com/0b7d', 'HTTPS://EXAMPLE.COM/']) {
      expect(agentUrlAllowed(url), url).toBe(true);
    }
  });

  test('refuses every other scheme', () => {
    for (const url of [
      'bonnie://passwords/',
      'file:///C:/Windows/win.ini',
      'chrome://gpu',
      'chrome-untrusted://terminal/',
      'devtools://devtools/bundled/inspector.html',
      'view-source:https://example.com/',
      'javascript:alert(1)',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html',
      'about:srcdoc',
      'about:config',
      'ftp://example.com/',
      'ws://example.com/',
    ]) {
      expect(agentUrlAllowed(url), url).toBe(false);
    }
  });

  test('judges the address the parser produces, whatever is mixed into the scheme', () => {
    for (const url of [
      'bon\tnie://passwords/',
      'bonnie\n://passwords/',
      'b\ro\nn\tnie://passwords/',
      '\tfile:///C:/Windows/win.ini',
      'fi\nle:///C:/Windows/win.ini',
      '  FILE:///C:/Windows/win.ini',
      '\u0001bonnie://settings/',
      ' \u0000 BoNnIe://settings/',
      'java\tscript:alert(1)',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      'view-\nsource:https://example.com/',
      'ChRoMe://gpu',
      'chr\tome://gpu',
      'dev\ntools://devtools/bundled/inspector.html',
    ]) {
      expect(agentUrlAllowed(url), JSON.stringify(url)).toBe(false);
    }
    // The same noise around an allowed address does not make it refused.
    expect(agentUrlAllowed(' ht\ttps://example.com/\n')).toBe(true);
  });

  test('refuses what is not an absolute address', () => {
    for (const url of ['', 'example.com', '//example.com/', 'bon\u0001nie://x/', undefined, null, 42, {}]) {
      expect(agentUrlAllowed(url), JSON.stringify(url)).toBe(false);
    }
  });
});

describe('pageOpenUrlAllowed', () => {
  test('allows the web and a blank page only', () => {
    expect(pageOpenUrlAllowed('https://example.com/')).toBe(true);
    expect(pageOpenUrlAllowed('http://127.0.0.1:8080/x')).toBe(true);
    expect(pageOpenUrlAllowed('about:blank')).toBe(true);
    expect(pageOpenUrlAllowed('blob:https://example.com/1')).toBe(true);
    for (const url of ['data:text/html,x', 'bonnie://about/?error=x', 'bon\tnie://about/', 'file:///C:/a.html', ' FILE:///C:/a.html', 'chrome://gpu', 'view-source:https://example.com/', 'javascript:1']) {
      expect(pageOpenUrlAllowed(url), JSON.stringify(url)).toBe(false);
    }
  });
});

describe('isInternalAddress', () => {
  test('recognises the internal scheme however it is spelled', () => {
    expect(isInternalAddress('bonnie://settings/')).toBe(true);
    expect(isInternalAddress(' BON\tNIE://about/?error=x')).toBe(true);
    expect(isInternalAddress('https://bonnie/')).toBe(false);
    expect(isInternalAddress('https://example.com/?next=bonnie://settings/')).toBe(false);
  });
});

describe('webUrlOrNull', () => {
  test('keeps web addresses and drops the rest', () => {
    expect(webUrlOrNull('https://example.com/a')).toBe('https://example.com/a');
    expect(webUrlOrNull('http://example.com')).toBe('http://example.com/');
    for (const url of ['javascript:alert(1)', 'java\tscript:alert(1)', 'bonnie://settings/', 'file:///C:/a', 'data:text/html,x', '', null]) {
      expect(webUrlOrNull(url), JSON.stringify(url)).toBeNull();
    }
  });
});

describe('local hosts', () => {
  test('loopback is decided on the whole host', () => {
    for (const host of ['localhost', 'LOCALHOST', 'app.localhost', 'localhost.', '127.0.0.1', '127.8.9.10', '[::1]']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ['localhost.example.com', 'localhost.evil.example', '127.evil.example', '127.0.0.1.evil.example', 'notlocalhost', '128.0.0.1', '1127.0.0.1', 'example.com']) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  test('private networks are decided on address ranges and reserved suffixes', () => {
    for (const host of ['10.0.0.5', '192.168.1.1', '172.16.0.1', '172.31.255.254', 'printer.local', 'app.test', 'svc.internal', 'localhost', '[::1]']) {
      expect(isLocalNetworkHost(host), host).toBe(true);
    }
    for (const host of [
      '10.evil.example',
      '127.evil.example',
      'localhost.evil.example',
      '192.168.evil.example',
      '172.16.evil.example',
      '172.32.0.1',
      '172.15.0.1',
      '11.0.0.1',
      '10.0.0.256',
      'local',
      'test',
      'evil-local',
      'example.com',
    ]) {
      expect(isLocalNetworkHost(host), host).toBe(false);
    }
  });

  test('a loopback feed address is http on this machine', () => {
    for (const url of ['http://127.0.0.1:8123/', 'http://localhost:9/feed/', 'http://[::1]:4000/']) expect(isLoopbackHttpUrl(url), url).toBe(true);
    for (const url of ['https://updates.example/', 'http://127.0.0.1.example/', 'http://localhost.example/', 'file:///C:/feed/', 'http://user@example.com@127.0.0.1.evil.example/', '']) {
      expect(isLoopbackHttpUrl(url), url).toBe(false);
    }
  });
});
