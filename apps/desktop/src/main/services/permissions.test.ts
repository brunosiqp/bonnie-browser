import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { internalNavigationAllowed } from '../page-guards';

vi.mock('electron', () => ({ BaseWindow: {}, dialog: {} }));

const { attachPermissions, fixedPermission } = await import('./permissions');
const here = dirname(fileURLToPath(import.meta.url));

describe('permissions that are never asked about', () => {
  test('keyboard lock is never granted', () => {
    expect(fixedPermission('keyboardLock')).toBe(false);
  });

  test('full screen and pointer lock are granted without a prompt', () => {
    expect(fixedPermission('fullscreen')).toBe(true);
    expect(fixedPermission('pointerLock')).toBe(true);
  });

  test('everything else is decided by the site settings', () => {
    for (const name of ['media', 'geolocation', 'notifications', 'clipboard-read', 'midi', 'display-capture', 'openExternal', 'unknown']) {
      expect(fixedPermission(name), name).toBeNull();
    }
  });

  test('both handlers of a session refuse keyboard lock without asking', () => {
    const handlers: { check?: (...args: unknown[]) => boolean; request?: (...args: unknown[]) => void } = {};
    const session = {
      setPermissionCheckHandler: (handler: (...args: unknown[]) => boolean) => void (handlers.check = handler),
      setPermissionRequestHandler: (handler: (...args: unknown[]) => void) => void (handlers.request = handler),
    };
    attachPermissions(session as never, { siteSettings: { getPermission: () => 'allow' } } as never, { persist: true });
    expect(handlers.check!(null, 'keyboardLock', 'https://example.com', {})).toBe(false);
    const answer = vi.fn();
    handlers.request!({ getURL: () => 'https://example.com/' }, 'keyboardLock', answer, { requestingUrl: 'https://example.com/' });
    expect(answer).toHaveBeenCalledWith(false);
  });
});

describe('the pointer lock', () => {
  test('is never given without the window being told which page got it', () => {
    const handlers: { request?: (...args: unknown[]) => void } = {};
    const session = {
      setPermissionCheckHandler: () => undefined,
      setPermissionRequestHandler: (handler: (...args: unknown[]) => void) => void (handlers.request = handler),
    };
    const order: string[] = [];
    const page = { getURL: () => 'https://game.example/' };
    attachPermissions(session as never, { siteSettings: { getPermission: () => 'ask' } } as never, {
      persist: true,
      granted: (contents, permission) => order.push(`told:${permission}:${contents === (page as never)}`),
    });
    handlers.request!(page, 'pointerLock', (granted: boolean) => order.push(`answer:${granted}`), {});
    expect(order).toEqual(['told:pointerLock:true', 'answer:true']);
    // A refused permission tells nobody.
    order.length = 0;
    handlers.request!(page, 'keyboardLock', (granted: boolean) => order.push(`answer:${granted}`), {});
    expect(order).toEqual(['answer:false']);
  });
});

describe('the log of saved passwords', () => {
  test('does not name the site', () => {
    const source = readFileSync(join(here, 'autofill.ts'), 'utf8');
    const logged = [...source.matchAll(/\blog\(([^;]*)\);/g)].map((match) => match[1]!);
    expect(logged.length).toBeGreaterThan(0);
    for (const argument of logged) expect(argument).not.toMatch(/host|origin|url|username|\$\{/i);
  });
});

describe('navigations started by web content', () => {
  test('never enter the pages of the browser from a web page', () => {
    for (const target of ['bonnie://about/?error=x&url=y', 'bonnie://settings/', ' BON\tNIE://passwords/']) {
      expect(internalNavigationAllowed(target, 'https://example.com/'), target).toBe(false);
      expect(internalNavigationAllowed(target, 'about:blank'), target).toBe(false);
      expect(internalNavigationAllowed(target, 'data:text/html,x'), target).toBe(false);
      expect(internalNavigationAllowed(target, ''), target).toBe(false);
      expect(internalNavigationAllowed(target, null), target).toBe(false);
    }
  });

  test('are free between pages of the browser and towards the web', () => {
    expect(internalNavigationAllowed('bonnie://passwords/', 'bonnie://settings/')).toBe(true);
    expect(internalNavigationAllowed('https://example.com/', 'bonnie://newtab/')).toBe(true);
    expect(internalNavigationAllowed('https://example.com/', 'https://other.example/')).toBe(true);
    expect(internalNavigationAllowed('https://example.com/?next=bonnie://settings/', 'https://other.example/')).toBe(true);
  });
});
