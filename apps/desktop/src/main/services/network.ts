import { ElectronBlocker, fromElectronDetails } from '@ghostery/adblocker-electron';
import { net, type CallbackResponse, type OnBeforeRequestListenerDetails, type Session } from 'electron';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLocalNetworkHost } from '../../shared/urls';
import { dispatcherFor } from './request-dispatcher';

const ENGINE_MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000;
const WEB_URLS = ['http://*/*', 'https://*/*'];
// The two handlers never answer the same request: one takes top-level navigations, the other
// everything else. The order only says which is asked first.
const HTTPS_FIRST_PRIORITY = 200;
const BLOCKING_PRIORITY = 100;

/** The preferences and the counter the guard works with in one group of sessions. */
export interface NetworkScopeOptions {
  blockingEnabled: () => boolean;
  httpsFirstEnabled: () => boolean;
  onBlocked: (requestHost: string, pageHost: string) => void;
}

export interface NetworkGuardOptions extends NetworkScopeOptions {
  cacheDir: string;
  log: (message: string) => void;
}

/**
 * What the guard remembers for the sessions of one owner (a user profile and its private
 * windows, or an agent session): its preferences, the hosts it upgraded to HTTPS and the
 * hosts the person allowed over plain HTTP. Nothing of it is seen by another owner.
 */
export class NetworkScope {
  readonly upgraded = new Set<string>();
  readonly insecureAllowed = new Set<string>();

  constructor(readonly options: NetworkScopeOptions) {}

  wasUpgraded(url: string): string | null {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || !this.upgraded.has(parsed.host)) return null;
      parsed.protocol = 'http:';
      return parsed.toString();
    } catch {
      return null;
    }
  }

  allowInsecure(url: string): void {
    try {
      this.insecureAllowed.add(new URL(url).host);
    } catch {
      /* ignore malformed input */
    }
  }
}

/**
 * Request pipeline shared by every browsing session: HTTPS-first upgrades for top-level
 * navigations and network-level blocking of ads and trackers. Filter lists are fetched at
 * run time and cached on disk; none are shipped with the application. The filter engine is
 * one for the whole app; preferences and remembered hosts belong to a scope.
 */
export class NetworkGuard {
  private blocker: ElectronBlocker | null = null;
  private loading: Promise<void> | null = null;
  /** The scope of sessions attached without one of their own. */
  private readonly shared: NetworkScope;

  constructor(private readonly options: NetworkGuardOptions) {
    this.shared = new NetworkScope(options);
  }

  /** A scope of its own for the sessions of one owner. */
  createScope(options: NetworkScopeOptions): NetworkScope {
    return new NetworkScope(options);
  }

  private get cacheFile(): string {
    return join(this.options.cacheDir, 'filters.bin');
  }

  /** Loads the cached engine, refreshing it in the background when stale. */
  ensureEngine(): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        if (existsSync(this.cacheFile)) {
          this.blocker = ElectronBlocker.deserialize(new Uint8Array(readFileSync(this.cacheFile)));
          if (Date.now() - statSync(this.cacheFile).mtimeMs < ENGINE_MAX_AGE_MS) return;
        }
      } catch (error) {
        this.options.log(`filter cache unreadable: ${String(error)}`);
      }
      try {
        const fetcher = ((url: unknown, init?: unknown) => net.fetch(String(url), init as RequestInit)) as unknown as Parameters<typeof ElectronBlocker.fromPrebuiltAdsAndTracking>[0];
        const fresh = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetcher);
        this.blocker = fresh;
        writeFileSync(this.cacheFile, fresh.serialize());
        this.options.log('filter lists updated');
      } catch (error) {
        this.options.log(`filter lists unavailable: ${String(error)}`);
      }
    })();
    return this.loading;
  }

  get ready(): boolean {
    return this.blocker !== null;
  }

  wasUpgraded(url: string): string | null {
    return this.shared.wasUpgraded(url);
  }

  allowInsecure(url: string): void {
    this.shared.allowInsecure(url);
  }

  /** Registers the two handlers of the guard in the request dispatcher of the session. */
  attach(session: Session, scope: NetworkScope = this.shared): void {
    const dispatcher = dispatcherFor(session, { log: this.options.log });
    dispatcher.register({
      id: 'network.https-first',
      priority: HTTPS_FIRST_PRIORITY,
      urls: WEB_URLS,
      onBeforeRequest: (details) => this.upgradeNavigation(details, scope),
    });
    dispatcher.register({
      id: 'network.blocking',
      priority: BLOCKING_PRIORITY,
      urls: WEB_URLS,
      onBeforeRequest: (details) => this.blockRequest(details, scope),
    });
  }

  /** HTTPS-first: a top-level navigation over plain HTTP is redirected to HTTPS. */
  private upgradeNavigation(details: OnBeforeRequestListenerDetails, scope: NetworkScope): CallbackResponse | undefined {
    if (details.resourceType !== 'mainFrame') return undefined;
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      return undefined;
    }
    if (
      url.protocol === 'http:' &&
      scope.options.httpsFirstEnabled() &&
      // Decided on the parsed host: only real local names and private address literals are exempt.
      !isLocalNetworkHost(url.hostname) &&
      !scope.insecureAllowed.has(url.host)
    ) {
      scope.upgraded.add(url.host);
      url.protocol = 'https:';
      return { redirectURL: url.toString() };
    }
    return undefined;
  }

  /** Blocking of ads and trackers. Top-level navigations are never blocked. */
  private blockRequest(details: OnBeforeRequestListenerDetails, scope: NetworkScope): CallbackResponse | undefined {
    if (details.resourceType === 'mainFrame') return undefined;
    if (!this.blocker || !scope.options.blockingEnabled()) return undefined;
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      return undefined;
    }
    try {
      const { match, redirect } = this.blocker.match(fromElectronDetails(details));
      if (redirect) return { redirectURL: redirect.dataUrl };
      if (match) {
        let pageHost = '';
        try {
          pageHost = new URL(details.referrer || details.frame?.top?.url || '').hostname;
        } catch {
          /* no page context */
        }
        scope.options.onBlocked(url.hostname, pageHost);
        return { cancel: true };
      }
    } catch {
      /* never let a filter error break a request */
    }
    return undefined;
  }
}
