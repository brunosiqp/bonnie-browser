import { describe, expect, test } from 'vitest';
import { newWindowStorage } from './link-windows';
import { DEFAULT_OPEN_LIMITS, OpenLimiter, blockedPopupsMessage } from './open-limiter';

describe('a new window for a link', () => {
  test('keeps the storage of the window the link was found in', () => {
    expect(newWindowStorage({ agent: false, isPrivate: false })).toBe('profile');
    expect(newWindowStorage({ agent: false, isPrivate: true })).toBe('same-private-session');
    expect(newWindowStorage({ agent: true, isPrivate: true })).toBe('none');
    expect(newWindowStorage({ agent: true, isPrivate: false })).toBe('none');
  });
});

describe('OpenLimiter', () => {
  test('caps the popup windows one opener has open at a time', () => {
    const limiter = new OpenLimiter();
    for (let live = 0; live < DEFAULT_OPEN_LIMITS.maxLivePopups; live += 1) expect(limiter.request(1, true, live, 1000 + live)).toBe('allow');
    expect(limiter.request(1, true, 5, 2000)).toBe('too-many-popups');
    // A tab is not a popup window, and another opener has its own allowance.
    expect(limiter.request(1, false, 5, 2000)).toBe('allow');
    expect(limiter.request(2, true, 0, 2000)).toBe('allow');
    // Closing one makes room again.
    expect(limiter.request(1, true, 4, 2100)).toBe('allow');
  });

  test('caps the popup windows of a whole browser window, whoever opens them', () => {
    const limiter = new OpenLimiter({ maxLivePopups: 5, maxWindowPopups: 8, maxOpens: 100, windowMs: 10_000 });
    expect(limiter.request(1, true, 0, 0, 7)).toBe('allow');
    expect(limiter.request(2, true, 0, 1, 8)).toBe('too-many-popups');
    expect(limiter.request(3, true, 2, 2, 9)).toBe('too-many-popups');
    // Tabs are not popup windows.
    expect(limiter.request(2, false, 0, 3, 8)).toBe('allow');
  });

  test('a chain of popups spends one allowance when counted against the tab it started from', () => {
    const limiter = new OpenLimiter();
    // Popup after popup, each opened by the one before: all charged to opener 1.
    for (let live = 0; live < DEFAULT_OPEN_LIMITS.maxLivePopups; live += 1) expect(limiter.request(1, true, live, live, live)).toBe('allow');
    expect(limiter.request(1, true, DEFAULT_OPEN_LIMITS.maxLivePopups, 100, DEFAULT_OPEN_LIMITS.maxLivePopups)).toBe('too-many-popups');
  });

  test('limits how fast one opener opens tabs and popups', () => {
    const limiter = new OpenLimiter({ maxLivePopups: 5, maxWindowPopups: 20, maxOpens: 10, windowMs: 10_000 });
    for (let index = 0; index < 10; index += 1) expect(limiter.request(7, false, 0, index * 100)).toBe('allow');
    expect(limiter.request(7, false, 0, 1000)).toBe('too-fast');
    expect(limiter.request(7, true, 0, 9999)).toBe('too-fast');
    expect(limiter.request(8, false, 0, 1000)).toBe('allow');
    // The window slides: the first opening is forgotten after ten seconds.
    expect(limiter.request(7, false, 0, 10_000)).toBe('allow');
    expect(limiter.request(7, false, 0, 10_050)).toBe('too-fast');
  });

  test('refused requests do not extend the wait', () => {
    const limiter = new OpenLimiter({ maxLivePopups: 5, maxWindowPopups: 20, maxOpens: 2, windowMs: 1000 });
    expect(limiter.request(1, false, 0, 0)).toBe('allow');
    expect(limiter.request(1, false, 0, 10)).toBe('allow');
    for (let at = 20; at < 1000; at += 50) expect(limiter.request(1, false, 0, at)).toBe('too-fast');
    expect(limiter.request(1, false, 0, 1011)).toBe('allow');
  });

  test('announces a refusal once per window and opener', () => {
    const limiter = new OpenLimiter({ maxLivePopups: 5, maxWindowPopups: 20, maxOpens: 10, windowMs: 1000 });
    expect(limiter.shouldAnnounce(1, 0)).toBe(true);
    expect(limiter.shouldAnnounce(1, 500)).toBe(false);
    expect(limiter.shouldAnnounce(2, 500)).toBe(true);
    expect(limiter.shouldAnnounce(1, 1000)).toBe(true);
  });

  test('forgets an opener that went away', () => {
    const limiter = new OpenLimiter({ maxLivePopups: 5, maxWindowPopups: 20, maxOpens: 1, windowMs: 1000 });
    expect(limiter.request(1, false, 0, 0)).toBe('allow');
    expect(limiter.request(1, false, 0, 1)).toBe('too-fast');
    limiter.forget(1);
    expect(limiter.request(1, false, 0, 2)).toBe('allow');
  });

  test('names the origin in the notice', () => {
    expect(blockedPopupsMessage('https://example.com')).toBe('Pop-ups from https://example.com were blocked');
    expect(blockedPopupsMessage('')).toBe('Pop-ups from this page were blocked');
  });
});
