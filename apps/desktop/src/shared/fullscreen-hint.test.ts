import { describe, expect, test } from 'vitest';
import { FULLSCREEN_HINT_MARKER, fullscreenHintDocument, fullscreenHintText, fullscreenHintUrl, pointerLockHintText } from './fullscreen-hint';

describe('full screen notice', () => {
  test('names the origin of the page and how to leave', () => {
    expect(fullscreenHintText('https://video.example.com/watch?v=1#t')).toBe('https://video.example.com is in full screen. Press Esc to exit.');
    expect(fullscreenHintText('http://127.0.0.1:4310/a')).toBe('http://127.0.0.1:4310 is in full screen. Press Esc to exit.');
  });

  test('the notice for a hidden pointer names the page the same way', () => {
    expect(pointerLockHintText('https://game.example.com/play?x=1')).toBe('https://game.example.com has hidden your pointer. Press Esc to show it.');
    expect(pointerLockHintText('https://bank.example@evil.example/')).toBe('https://evil.example has hidden your pointer. Press Esc to show it.');
    expect(pointerLockHintText('about:blank', 'https://opener.example')).toBe('https://opener.example has hidden your pointer. Press Esc to show it.');
    expect(pointerLockHintText('data:text/html,x')).toBe('This page has hidden your pointer. Press Esc to show it.');
  });

  test('shows the real host, in punycode and without user-info', () => {
    expect(fullscreenHintText('https://bank.example@evil.example/')).toContain('https://evil.example is in full screen');
    expect(fullscreenHintText('https://bücher.example/')).toContain('https://xn--bcher-kva.example ');
  });

  test('keeps the end of a long host', () => {
    const text = fullscreenHintText(`https://${'accounts.bank.example.'.repeat(6)}evil.example/`);
    expect(text).toMatch(/^https:\/\/….*evil\.example is in full screen/);
    expect(text.length).toBeLessThan(110);
  });

  test('a blank document is named after its owner, or not at all', () => {
    expect(fullscreenHintText('about:blank', 'https://opener.example')).toBe('https://opener.example is in full screen. Press Esc to exit.');
    expect(fullscreenHintText('about:blank')).toBe('This page is in full screen. Press Esc to exit.');
    expect(fullscreenHintText('data:text/html,<h1>https://bank.example</h1>')).toBe('This page is in full screen. Press Esc to exit.');
    expect(fullscreenHintText('')).toBe('This page is in full screen. Press Esc to exit.');
  });

  test('the document carries the text escaped and loads nothing', () => {
    const html = fullscreenHintDocument('<img src=x onerror=1> & "q" is in full screen.', false);
    expect(html).toContain('&#60;img src=x onerror=1&#62; &#38; &#34;q&#34; is in full screen.');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain(FULLSCREEN_HINT_MARKER);
    expect(fullscreenHintUrl('x', true).startsWith('data:text/html;charset=utf-8,')).toBe(true);
  });
});
