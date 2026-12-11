import { describe, expect, test } from 'vitest';
import { UNKNOWN_SOURCE, existingMarkIsStricter, markReferrerUrl, markSourceUrl, zoneIdentifierText, zoneOf } from '../../shared/origin-mark';
import { markStreamPath, writeOriginMark, type MarkFileSystem } from './origin-mark';

describe('the source written to the mark', () => {
  test('a web address is kept without credentials and fragment', () => {
    expect(markSourceUrl('https://files.example/a/tool.zip?v=2')).toBe('https://files.example/a/tool.zip?v=2');
    expect(markSourceUrl('https://user:secret@files.example/tool.zip#part')).toBe('https://files.example/tool.zip');
    expect(markSourceUrl('http://user@127.0.0.1:8080/x#y')).toBe('http://127.0.0.1:8080/x');
    expect(markSourceUrl(' HTTPS://Files.Example/tool.zip ')).toBe('https://files.example/tool.zip');
  });

  test('local files and pages of the browser are never written', () => {
    for (const url of ['file:///C:/Users/me/secret.txt', 'bonnie://downloads/', ' FILE:///C:/x', 'bon\tnie://settings/', 'chrome://gpu', 'javascript:1', 'not a url', '', null, undefined]) {
      expect(markSourceUrl(url, 'file:///C:/Users/me/page.html'), String(url)).toBe(UNKNOWN_SOURCE);
      expect(markReferrerUrl(url), String(url)).toBeNull();
    }
    expect(markSourceUrl('https://files.example/a', 'bonnie://newtab/')).toBe('https://files.example/a');
  });

  test('a document made by a page is attributed to the origin of that page', () => {
    expect(markSourceUrl('blob:https://app.example/0b7d-11', 'https://other.example/')).toBe('https://app.example/');
    expect(markSourceUrl('blob:null/0b7d-11', 'https://user:pw@app.example/editor?doc=1#x')).toBe('https://app.example/');
    expect(markSourceUrl('data:text/plain;base64,QUJD', 'https://app.example/editor?doc=1')).toBe('https://app.example/');
    expect(markSourceUrl('data:text/plain,abc', null)).toBe(UNKNOWN_SOURCE);
    expect(markSourceUrl('blob:null/1', 'file:///C:/page.html')).toBe(UNKNOWN_SOURCE);
    expect(markSourceUrl('data:text/plain,abc', 'bonnie://newtab/')).toBe(UNKNOWN_SOURCE);
  });
});

describe('the text of the mark', () => {
  test('names the internet zone, the referrer and the final address', () => {
    expect(zoneIdentifierText({ url: 'https://user:secret@files.example/tool.zip#part', referrer: 'https://page.example/list?q=1#top' })).toBe(
      '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://page.example/list?q=1\r\nHostUrl=https://files.example/tool.zip\r\n',
    );
  });

  test('leaves the referrer out when it is unknown or not a web address', () => {
    expect(zoneIdentifierText({ url: 'https://files.example/tool.zip' })).toBe('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://files.example/tool.zip\r\n');
    expect(zoneIdentifierText({ url: 'https://files.example/tool.zip', referrer: 'bonnie://newtab/' })).not.toContain('ReferrerUrl');
    expect(zoneIdentifierText({ url: 'file:///C:/x', referrer: 'file:///C:/y' })).toBe('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n');
  });

  test('an address cannot add lines of its own', () => {
    const text = zoneIdentifierText({ url: 'https://files.example/a\r\nZoneId=0\r\n', referrer: 'https://page.example/\nZoneId=0' });
    expect(text.split('\r\n')).toHaveLength(5);
    expect(text.split('\r\n').filter((line) => /^\s*ZoneId/i.test(line))).toEqual(['ZoneId=3']);
    expect(zoneOf(text)).toBe(3);
  });

  test('reads the zone of an existing mark', () => {
    expect(zoneOf('[ZoneTransfer]\r\nZoneId=4\r\n')).toBe(4);
    expect(zoneOf('\uFEFF[ZoneTransfer]\nzoneid = 3\nHostUrl=https://x.example/')).toBe(3);
    expect(zoneOf('[ZoneTransfer]\r\nZoneId=9\r\n')).toBeNull();
    expect(zoneOf('garbage')).toBeNull();
    expect(existingMarkIsStricter('[ZoneTransfer]\r\nZoneId=4\r\n')).toBe(true);
    for (const text of ['[ZoneTransfer]\r\nZoneId=3\r\n', '[ZoneTransfer]\r\nZoneId=0\r\n', 'garbage', '', null]) expect(existingMarkIsStricter(text), String(text)).toBe(false);
  });
});

function memoryFs(initial: Record<string, string>): MarkFileSystem & { files: Record<string, string> } {
  const files = { ...initial };
  return {
    files,
    exists: (path) => Object.hasOwn(files, path),
    read: (path) => {
      if (!Object.hasOwn(files, path)) throw new Error('ENOENT');
      return files[path]!;
    },
    write: (path, text) => void (files[path] = text),
  };
}

describe('writing the mark', () => {
  const file = 'C:\\Downloads\\tool.zip';
  const mark = { url: 'https://files.example/tool.zip', referrer: 'https://page.example/' };

  test('on Windows the stream of the file gets the mark', () => {
    const fs = memoryFs({ [file]: 'data' });
    expect(writeOriginMark(file, mark, 'win32', fs)).toBe('written');
    expect(markStreamPath(file)).toBe('C:\\Downloads\\tool.zip:Zone.Identifier');
    expect(fs.files[markStreamPath(file)]).toBe('[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://page.example/\r\nHostUrl=https://files.example/tool.zip\r\n');
    expect(fs.files[file]).toBe('data');
  });

  test('a weaker or unreadable mark is replaced, a stricter one is kept', () => {
    for (const existing of ['[ZoneTransfer]\r\nZoneId=0\r\n', '[ZoneTransfer]\r\nZoneId=1\r\n', '[ZoneTransfer]\r\nZoneId=3\r\n', 'garbage']) {
      const fs = memoryFs({ [file]: 'data', [markStreamPath(file)]: existing });
      expect(writeOriginMark(file, mark, 'win32', fs), existing).toBe('written');
      expect(zoneOf(fs.files[markStreamPath(file)]!)).toBe(3);
    }
    const strict = '[ZoneTransfer]\r\nZoneId=4\r\n';
    const fs = memoryFs({ [file]: 'data', [markStreamPath(file)]: strict });
    expect(writeOriginMark(file, mark, 'win32', fs)).toBe('kept-stricter');
    expect(fs.files[markStreamPath(file)]).toBe(strict);
  });

  test('other systems have no such mark and nothing is written', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const fs = memoryFs({ [file]: 'data' });
      expect(writeOriginMark(file, mark, platform, fs)).toBe('not-applicable');
      expect(Object.keys(fs.files)).toEqual([file]);
    }
  });

  test('a failure is reported to the caller and leaves the file alone', () => {
    const fs = memoryFs({ [file]: 'data' });
    fs.write = () => {
      throw new Error('EPERM');
    };
    expect(() => writeOriginMark(file, mark, 'win32', fs)).toThrow('EPERM');
    expect(fs.files[file]).toBe('data');
    expect(() => writeOriginMark('C:\\Downloads\\missing.zip', mark, 'win32', fs)).toThrow(/not there/);
  });
});
