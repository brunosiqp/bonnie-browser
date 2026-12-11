import type { BrowserStore } from '@bonnie/browser-core';
import type { Session, WebContents } from 'electron';
import { join } from 'node:path';
import { registerInternalProtocol } from './internal';
import type { DownloadManager, DownloadPolicy } from './services/downloads';
import type { NetworkGuard, NetworkScope } from './services/network';
import { attachPermissions } from './services/permissions';

/** Who a browsing session belongs to, and with it everything the session is wired to. */
export interface SessionOwner {
  /**
   * True for the session of an agent: it gets neither the pages of the browser nor the local
   * file system.
   */
  agent: boolean;
  guard: NetworkGuard;
  /** Preferences and remembered hosts of the owner; never those of another one. */
  scope: NetworkScope;
  downloads: DownloadManager;
  downloadPolicy: DownloadPolicy;
  /** Site permissions of the owner; null when it keeps none. */
  store: BrowserStore | null;
  /** Whether a permission decision may be remembered. */
  rememberPermissions: boolean;
  /** A page of the session was given the mouse pointer. */
  pointerLockGranted: (contents: WebContents) => void;
}

const prepared = new WeakSet<Session>();

/**
 * Wires a session to its owner, once: the pages of the browser (or their refusal), the user
 * agent, the request guard, downloads and site permissions. Everything a page of the session
 * can reach from here on is the owner's.
 */
export function prepareSession(ses: Session, owner: SessionOwner): Session {
  if (prepared.has(ses)) return ses;
  prepared.add(ses);
  if (owner.agent) {
    // Agent sessions get neither the browser's own pages nor the local file system.
    ses.protocol.handle('file', () => new Response('Forbidden', { status: 403 }));
  } else {
    registerInternalProtocol(ses, join(__dirname, '../renderer'));
  }
  // Present as a regular Chromium browser: embedded-shell tokens break some sign-in flows.
  ses.setUserAgent(
    ses
      .getUserAgent()
      .replace(/\sElectron\/\S+/i, '')
      .replace(/\s@?bonnie\S*\/\S+/i, ''),
  );
  owner.guard.attach(ses, owner.scope);
  owner.downloads.attach(ses, owner.downloadPolicy);
  attachPermissions(ses, owner.store, {
    persist: owner.rememberPermissions,
    granted: (contents, permission) => {
      if (permission === 'pointerLock') owner.pointerLockGranted(contents);
    },
  });
  return ses;
}
