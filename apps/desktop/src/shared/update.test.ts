import { describe, expect, it } from 'vitest';
import { isNewerVersion, releasePageUrl, updateFeedOverride, versionFromFeed } from './update';

describe('update helpers', () => {
  it('compares versions number by number', () => {
    expect(isNewerVersion('1.0.1', '1.0.0')).toBe(true);
    expect(isNewerVersion('1.10.0', '1.9.9')).toBe(true);
    expect(isNewerVersion('v2.0.0', '1.99.99')).toBe(true);
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('1.0.0', '1.0.1')).toBe(false);
  });

  it('puts a release after its pre-releases', () => {
    expect(isNewerVersion('1.1.0', '1.1.0-rc.1')).toBe(true);
    expect(isNewerVersion('1.1.0-rc.1', '1.1.0')).toBe(false);
    expect(isNewerVersion('1.1.0-rc.2', '1.1.0-rc.1')).toBe(true);
  });

  it('never calls an unreadable version newer', () => {
    expect(isNewerVersion('latest', '1.0.0')).toBe(false);
    expect(isNewerVersion('', '1.0.0')).toBe(false);
    expect(isNewerVersion('9.9', '1.0.0')).toBe(false);
  });

  it('reads the version of an update manifest', () => {
    expect(versionFromFeed('version: 1.0.1\nfiles:\n  - url: Bonnie-Setup-1.0.1-x64.exe\n')).toBe('1.0.1');
    expect(versionFromFeed("version: '1.2.0'\r\npath: x.exe\r\n")).toBe('1.2.0');
    expect(versionFromFeed('files: []')).toBeNull();
  });

  it('takes a feed from the environment only when it is served from this machine', () => {
    expect(updateFeedOverride(undefined, true)).toEqual({ feed: null, ignored: false });
    expect(updateFeedOverride('', true)).toEqual({ feed: null, ignored: false });
    for (const feed of ['http://127.0.0.1:8123/', 'http://localhost:4000/feed', 'http://[::1]:9/']) {
      expect(updateFeedOverride(feed, true), feed).toEqual({ feed, ignored: false });
    }
    // What is handed on is the parsed address, not the text as given.
    expect(updateFeedOverride('  HTTP://LOCALHOST:4000/a/../feed/#x ', true)).toEqual({ feed: 'http://localhost:4000/feed/', ignored: false });
    expect(updateFeedOverride('http://127.0.0.1:8123', true)).toEqual({ feed: 'http://127.0.0.1:8123/', ignored: false });
    for (const feed of [
      'https://updates.example/',
      'http://updates.example/',
      'http://127.0.0.1.updates.example/',
      'http://localhost.updates.example/',
      'http://127.0.0.2/',
      'http://192.168.1.10/',
      'https://127.0.0.1/',
      'http://user:pass@127.0.0.1/',
      'file:///C:/feed/',
      '\\\\server\\share\\feed',
      'not a url',
    ]) {
      expect(updateFeedOverride(feed, true), feed).toEqual({ feed: null, ignored: 'address' });
    }
  });

  it('takes no feed from the environment on the profile of the person', () => {
    for (const feed of ['http://127.0.0.1:8123/', 'http://localhost:4000/feed', 'https://updates.example/']) {
      expect(updateFeedOverride(feed, false), feed).toEqual({ feed: null, ignored: 'profile' });
    }
    expect(updateFeedOverride(undefined, false)).toEqual({ feed: null, ignored: false });
  });

  it('builds the release address from a plain version only', () => {
    expect(releasePageUrl('1.0.1')).toBe('https://github.com/brunosiqp/bonnie-browser/releases/tag/v1.0.1');
    expect(releasePageUrl('1.0.1/../../evil')).toBe('https://github.com/brunosiqp/bonnie-browser/releases/latest');
  });
});
