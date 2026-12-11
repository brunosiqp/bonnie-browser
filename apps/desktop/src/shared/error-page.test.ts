import { describe, expect, test } from 'vitest';
import { errorPageParams } from './error-page';
import { vaultNotice, vaultStatusMessage } from './vault-notice';

const read = (query: string) => errorPageParams(new URLSearchParams(query));

describe('error page parameters', () => {
  test('a failed web address is kept with a plain description', () => {
    expect(read(`error=${encodeURIComponent('ERR_NAME_NOT_RESOLVED')}&url=${encodeURIComponent('https://example.com/a?b=1')}`)).toEqual({
      error: 'name not resolved',
      failedUrl: 'https://example.com/a?b=1',
      insecure: null,
    });
  });

  test('the retry link is only ever a web address', () => {
    for (const url of ['javascript:alert(1)', 'java\tscript:alert(1)', 'bonnie://settings/', 'file:///C:/Windows/win.ini', 'data:text/html,x', ' JAVASCRIPT:1', 'example.com']) {
      expect(read(`error=x&url=${encodeURIComponent(url)}`).failedUrl, JSON.stringify(url)).toBeNull();
    }
  });

  test('the description is reduced to plain words', () => {
    const { error } = read(`error=${encodeURIComponent('<b>Call 555-0100</b>\nhttps://support.example ' + 'x'.repeat(400))}`);
    expect(error).toMatch(/^[a-z0-9 ]+$/);
    expect(error!.length).toBeLessThanOrEqual(120);
    expect(read('error=%20%20').error).toBe('unknown error');
    expect(read('').error).toBeNull();
  });

  test('the insecure address must be plain http', () => {
    expect(read(`insecure=${encodeURIComponent('http://example.com/')}`).insecure).toBe('http://example.com/');
    for (const url of ['https://example.com/', 'javascript:1', 'bonnie://settings/', 'file:///C:/a']) {
      expect(read(`insecure=${encodeURIComponent(url)}`).insecure, url).toBeNull();
    }
  });
});

describe('vault notices', () => {
  test('nothing is said when the vault is protected', () => {
    expect(vaultStatusMessage({ recovery: null, unprotected: false })).toBeNull();
    expect(vaultStatusMessage({ recovery: 'backup', unprotected: false })).toBeNull();
    expect(vaultNotice({ recovery: null, unprotected: false }, false)).toBeNull();
  });

  test('a reset and an unprotected key are both made visible', () => {
    expect(vaultStatusMessage({ recovery: 'reset', unprotected: false })).toMatch(/started over/);
    expect(vaultStatusMessage({ recovery: null, unprotected: true })).toMatch(/without operating system protection/);
    expect(vaultNotice({ recovery: 'reset', unprotected: false }, true)).toMatch(/reset/);
  });

  test('the unprotected notice is shown once', () => {
    expect(vaultNotice({ recovery: null, unprotected: true }, false)).toMatch(/not protected/);
    expect(vaultNotice({ recovery: null, unprotected: true }, true)).toBeNull();
  });
});
