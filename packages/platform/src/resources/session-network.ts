import type { CdpEvent } from '../engine/cdp-client.js';
import type { BrowserController, PageEntry } from '../engine/controller.js';
import type { ManagedSession } from '../engine/engine.js';
import type { SessionConfig } from '../schema/session-config.js';
import type { CertificateService } from './certificates.js';
import type { WebBotAuth } from './web-bot-auth.js';

/**
 * Hosts of advertising and tracking services blocked when `browser.adblock`
 * is active. Deliberately short: it covers the networks seen most often and
 * is maintained by hand in this file.
 */
export const AD_HOSTS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'googletagservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'adservice.google.com',
  '2mdn.net',
  'adnxs.com',
  'adsrvr.org',
  'adform.net',
  'adroll.com',
  'advertising.com',
  'amazon-adsystem.com',
  'bidswitch.net',
  'casalemedia.com',
  'criteo.com',
  'criteo.net',
  'indexww.com',
  'lijit.com',
  'media.net',
  'mgid.com',
  'moatads.com',
  'openx.net',
  'outbrain.com',
  'pubmatic.com',
  'quantserve.com',
  'revcontent.com',
  'rubiconproject.com',
  'scorecardresearch.com',
  'serving-sys.com',
  'sharethrough.com',
  'smartadserver.com',
  'taboola.com',
  'teads.tv',
  'triplelift.com',
  'yieldmo.com',
  'zedo.com',
  'exoclick.com',
  'popads.net',
  'propellerads.com',
  'ads-twitter.com',
  'analytics.twitter.com',
  'ads.linkedin.com',
  'analytics.tiktok.com',
  'bat.bing.com',
  'clarity.ms',
  'mc.yandex.ru',
  'chartbeat.com',
  'crazyegg.com',
  'fullstory.com',
  'hotjar.com',
  'mixpanel.com',
  'mouseflow.com',
] as const;

/** URL patterns for `Network.setBlockedURLs`: each host and all of its subdomains. */
export function adBlockPatterns(hosts: readonly string[] = AD_HOSTS): string[] {
  return hosts.flatMap((host) => [`*://${host}/*`, `*://*.${host}/*`]);
}

/** Containers used by common consent banners. Hidden with CSS only; nothing is clicked. */
export const COOKIE_BANNER_SELECTORS = [
  '#onetrust-consent-sdk',
  '#onetrust-banner-sdk',
  '#CybotCookiebotDialog',
  '#CybotCookiebotDialogBodyUnderlay',
  '#cookie-banner',
  '#cookie-consent',
  '#cookie-notice',
  '#cookie-law-info-bar',
  '#cookieConsent',
  '#cookiescript_injected',
  '#didomi-host',
  '#qc-cmp2-container',
  '#sp-cc',
  '#truste-consent-track',
  '#usercentrics-root',
  '.cc-window',
  '.cc-banner',
  '.cookie-banner',
  '.cookie-consent',
  '.cookie-notice',
  '.cky-consent-container',
  '.cmp-container',
  '.fc-consent-root',
  '.osano-cm-window',
  '[id^="sp_message_container_"]',
  '[class*="cookie-banner"]',
  '[aria-label="cookieconsent"]',
] as const;

export function cookieBannerScript(selectors: readonly string[] = COOKIE_BANNER_SELECTORS): string {
  const css = `${selectors.join(',')}{display:none!important;visibility:hidden!important;pointer-events:none!important}`;
  return `(() => {
  const add = () => {
    if (!document.documentElement || document.querySelector('style[data-bonnie-cookie-banners]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-bonnie-cookie-banners', '');
    style.textContent = ${JSON.stringify(css)};
    (document.head || document.documentElement).appendChild(style);
  };
  add();
  document.addEventListener('DOMContentLoaded', add, { once: true });
})();`;
}

export interface NetworkSettings {
  /** Block ad / tracker hosts and hide consent banners. On unless switched off. */
  adblock: boolean;
  webBotAuth: boolean;
}

export function resolveNetworkSettings(config: SessionConfig): NetworkSettings {
  return {
    adblock: config.browser?.adblock?.active ?? true,
    webBotAuth: config.browser?.web_bot_auth?.active ?? false,
  };
}

export interface SessionNetworkDeps {
  certificates: CertificateService;
  webBotAuth: WebBotAuth;
}

/**
 * Applies the network features of a session to each of its pages:
 *
 * - ad blocking (`Network.setBlockedURLs`) and consent banner hiding,
 * - proxy credentials (`Fetch.authRequired`),
 * - request signing (`Fetch.requestPaused`, when `web_bot_auth` is on),
 * - acceptance of certificate errors for hosts signed by an uploaded authority.
 *
 * The popup blocker is the browser's own and is controlled by a launch switch.
 * Pages are set up when the platform attaches to them, so the first requests
 * of a window opened by a page can leave before its setup is complete.
 */
export class SessionNetwork {
  constructor(private readonly deps: SessionNetworkDeps) {}

  async attach(session: ManagedSession): Promise<void> {
    const controller = session.controller;
    if (!controller) return;
    const settings = resolveNetworkSettings(session.config);
    const proxy = session.settings.proxy;
    const proxyAuth = proxy?.username ? { username: proxy.username, password: proxy.password ?? '' } : null;
    const signing = settings.webBotAuth;
    const trustCustomCas = this.deps.certificates.count() > 0;
    if (signing) await this.deps.webBotAuth.init();
    if (!settings.adblock && !proxyAuth && !signing && !trustCustomCas) return;

    const patterns = adBlockPatterns();
    const bannerScript = cookieBannerScript();
    const send = (page: PageEntry, method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
      controller.send(page, method, params).catch(() => undefined);

    const setUp = async (page: PageEntry): Promise<void> => {
      const work: Array<Promise<unknown>> = [];
      if (settings.adblock) {
        work.push(
          send(page, 'Network.enable').then(() =>
            controller
              .send(page, 'Network.setBlockedURLs', { urls: patterns })
              // Newer protocol revisions take pattern objects instead of strings.
              .catch(() => send(page, 'Network.setBlockedURLs', { urlPatterns: patterns.map((urlPattern) => ({ urlPattern, block: true })) })),
          ),
          send(page, 'Page.addScriptToEvaluateOnNewDocument', { source: bannerScript }),
        );
      }
      if (proxyAuth || signing) {
        work.push(
          send(page, 'Fetch.enable', {
            handleAuthRequests: proxyAuth !== null,
            patterns: [{ urlPattern: '*', requestStage: 'Request' }],
          }),
        );
      }
      if (trustCustomCas) {
        work.push(send(page, 'Security.enable').then(() => send(page, 'Security.setOverrideCertificateErrors', { override: true })));
      }
      await Promise.all(work);
    };

    const authAttempts = new Map<string, number>();
    controller.onPageEvent((page, event) => {
      switch (event.method) {
        case 'Fetch.requestPaused':
          void this.continueRequest(controller, page, event, signing);
          break;
        case 'Fetch.authRequired':
          void this.answerAuth(controller, page, event, proxyAuth, authAttempts);
          break;
        case 'Security.certificateError':
          void this.judgeCertificate(controller, page, event);
          break;
        default:
          break;
      }
    });
    controller.onPageAttached(setUp);
    await Promise.all(controller.pages().map(setUp));
  }

  private async continueRequest(controller: BrowserController, page: PageEntry, event: CdpEvent, signing: boolean): Promise<void> {
    const requestId = event.params['requestId'];
    const request = (event.params['request'] ?? {}) as { url?: string; headers?: Record<string, string> };
    const params: Record<string, unknown> = { requestId };
    const isResponseStage = event.params['responseStatusCode'] !== undefined || event.params['responseErrorReason'] !== undefined;
    if (signing && !isResponseStage && request.url && /^https?:/i.test(request.url)) {
      try {
        const signed = this.deps.webBotAuth.signRequest(request.url);
        const headers = Object.entries(request.headers ?? {}).filter(
          ([name]) => !['signature', 'signature-input', 'signature-agent'].includes(name.toLowerCase()),
        );
        params['headers'] = [...headers, ...Object.entries(signed)].map(([name, value]) => ({ name, value: String(value) }));
      } catch {
        // Without a usable key the request goes out unsigned.
      }
    }
    await controller.send(page, 'Fetch.continueRequest', params).catch(() => undefined);
  }

  private async answerAuth(
    controller: BrowserController,
    page: PageEntry,
    event: CdpEvent,
    proxyAuth: { username: string; password: string } | null,
    attempts: Map<string, number>,
  ): Promise<void> {
    const requestId = String(event.params['requestId']);
    const challenge = (event.params['authChallenge'] ?? {}) as { source?: string };
    let response: Record<string, unknown> = { response: 'Default' };
    if (challenge.source === 'Proxy' && proxyAuth) {
      const seen = attempts.get(requestId) ?? 0;
      attempts.set(requestId, seen + 1);
      if (attempts.size > 2000) attempts.delete(attempts.keys().next().value as string);
      // The proxy asking again means it rejected the credentials: stop instead of looping.
      response = seen === 0 ? { response: 'ProvideCredentials', ...proxyAuth } : { response: 'CancelAuth' };
    }
    await controller.send(page, 'Fetch.continueWithAuth', { requestId, authChallengeResponse: response }).catch(() => undefined);
  }

  private async judgeCertificate(controller: BrowserController, page: PageEntry, event: CdpEvent): Promise<void> {
    let trusted = false;
    try {
      const url = new URL(String(event.params['requestURL'] ?? ''));
      if (url.protocol === 'https:' || url.protocol === 'wss:') {
        trusted = await this.deps.certificates.isHostTrusted(url.hostname, Number(url.port) || 443);
      }
    } catch {
      trusted = false;
    }
    await controller
      .send(page, 'Security.handleCertificateError', { eventId: event.params['eventId'], action: trusted ? 'continue' : 'cancel' })
      .catch(() => undefined);
  }
}
