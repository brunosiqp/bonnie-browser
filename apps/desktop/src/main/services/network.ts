import { ElectronBlocker, fromElectronDetails } from '@ghostery/adblocker-electron';
import { net, type Session } from 'electron';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLocalNetworkHost } from '../../shared/urls';

const ENGINE_MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000;

export interface NetworkGuardOptions {
  cacheDir: string;
  blockingEnabled: () => boolean;
  httpsFirstEnabled: () => boolean;
  onBlocked: (requestHost: string, pageHost: string) => void;
  log: (message: string) => void;
}

/**
 * Request pipeline shared by every browsing session: HTTPS-first upgrades for top-level
 * navigations and network-level blocking of ads and trackers. Filter lists are fetched at
 * run time and cached on disk; none are shipped with the application.
 */
export class NetworkGuard {
  private blocker: ElectronBlocker | null = null;
  private loading: Promise<void> | null = null;
  private readonly upgraded = new Set<string>();
  private readonly insecureAllowed = new Set<string>();

  constructor(private readonly options: NetworkGuardOptions) {}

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

  attach(session: Session): void {
    session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      let url: URL;
      try {
        url = new URL(details.url);
      } catch {
        callback({});
        return;
      }
      if (details.resourceType === 'mainFrame') {
        if (
          url.protocol === 'http:' &&
          this.options.httpsFirstEnabled() &&
          // Decided on the parsed host: only real local names and private address literals are exempt.
          !isLocalNetworkHost(url.hostname) &&
          !this.insecureAllowed.has(url.host)
        ) {
          this.upgraded.add(url.host);
          url.protocol = 'https:';
          callback({ redirectURL: url.toString() });
          return;
        }
        callback({});
        return;
      }
      if (!this.blocker || !this.options.blockingEnabled()) {
        callback({});
        return;
      }
      try {
        const { match, redirect } = this.blocker.match(fromElectronDetails(details));
        if (redirect) {
          callback({ redirectURL: redirect.dataUrl });
          return;
        }
        if (match) {
          let pageHost = '';
          try {
            pageHost = new URL(details.referrer || details.frame?.top?.url || '').hostname;
          } catch {
            /* no page context */
          }
          this.options.onBlocked(url.hostname, pageHost);
          callback({ cancel: true });
          return;
        }
      } catch {
        /* never let a filter error break a request */
      }
      callback({});
    });
  }
}
