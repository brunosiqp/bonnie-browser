import { ApiError } from '../errors.js';
import { delay } from '../util/ids.js';
import { type CdpClient, type CdpEvent } from './cdp-client.js';
import { PointerState, type PageSend } from './input.js';
import { PROTOCOL_NAVIGATION_SCHEMES, assertNavigableUrl, checkNavigationUrl } from './navigation-policy.js';

export interface PageEntry {
  targetId: string;
  /** Flattened protocol session attached to the page. */
  sessionId: string;
  url: string;
  title: string;
}

export interface ScreencastFrame {
  /** JPEG bytes. */
  data: Buffer;
  targetId: string;
  /** Milliseconds since the Unix epoch. */
  timestamp: number;
  /** Size of the page viewport in CSS pixels; input coordinates use this space. */
  deviceWidth: number;
  deviceHeight: number;
}

export type FrameListener = (frame: ScreencastFrame) => void;
export type PageEventListener = (page: PageEntry, event: CdpEvent) => void;

export interface BrowserControllerOptions {
  /** Enable the Network and Log domains on every page (needed for HAR and console capture). */
  trace: boolean;
  screencastQuality?: number;
}

const INTERNAL_URL_PREFIXES = ['devtools://', 'chrome-extension://', 'chrome://', 'edge://'];
/** What a browser shows in a tab opened by hand. */
const NEW_TAB_PAGES = new Set(['chrome://newtab/', 'chrome://new-tab-page/', 'edge://newtab/']);

/**
 * The platform's own protocol connection to a session. It tracks page targets,
 * decides which one is the "active page" (the most recently opened page that is
 * still alive), fans screencast frames out to subscribers and offers the small
 * set of page operations the REST API needs.
 *
 * This connection is not counted as a client connection for the idle timeout.
 */
export class BrowserController {
  readonly pointer = new PointerState();
  /** Per-session clipboard. Sessions never share the operating system clipboard. */
  clipboardText = '';

  private readonly pageMap = new Map<string, PageEntry>();
  private readonly bySession = new Map<string, PageEntry>();
  private readonly internalTargets = new Set<string>();
  private readonly attaching = new Map<string, Promise<void>>();
  private readonly closingTargets = new Set<string>();
  private activeTargetId: string | null = null;

  private readonly frameListeners = new Set<FrameListener>();
  private readonly pageEventListeners = new Set<PageEventListener>();
  private readonly pageAttachedListeners = new Set<(page: PageEntry) => void | Promise<void>>();
  private readonly activeChangeListeners = new Set<(page: PageEntry | undefined) => void>();
  private screencastTargetId: string | null = null;
  private lastFrame: ScreencastFrame | null = null;
  private closed = false;

  constructor(
    readonly client: CdpClient,
    private readonly options: BrowserControllerOptions,
  ) {}

  async start(): Promise<void> {
    this.client.onEvent((event) => this.handleEvent(event));
    await this.client.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await this.client.send<{ targetInfos: Array<Record<string, unknown>> }>(
      'Target.getTargets',
    );
    await Promise.all(targetInfos.map((info) => (this.closeIfOffLimits(info) ? undefined : this.trackTarget(info))));
    // A browser may start without any window; the API always needs a page.
    if (!this.activePage()) {
      const deadline = Date.now() + 3000;
      while (!this.activePage() && Date.now() < deadline) await delay(25);
      if (!this.activePage()) await this.createPage('about:blank');
    }
  }

  close(): void {
    this.closed = true;
    this.frameListeners.clear();
    this.pageEventListeners.clear();
    this.client.close();
  }

  // ------------------------------------------------------------------ pages

  pages(): PageEntry[] {
    return [...this.pageMap.values()].filter((page) => !this.internalTargets.has(page.targetId));
  }

  /** Asks the browser for the current address and title of every page; change events can lag or be missed. */
  async refreshPages(): Promise<PageEntry[]> {
    await Promise.all(
      this.pages().map(async (page) => {
        const answer = (await this.client.send('Target.getTargetInfo', { targetId: page.targetId }).catch(() => null)) as { targetInfo?: { url?: string; title?: string } } | null;
        if (answer?.targetInfo?.url) page.url = answer.targetInfo.url;
        if (typeof answer?.targetInfo?.title === 'string' && answer.targetInfo.title) page.title = answer.targetInfo.title;
      }),
    );
    return this.pages();
  }

  activePage(): PageEntry | undefined {
    return this.activeTargetId ? this.pageMap.get(this.activeTargetId) : undefined;
  }

  requireActivePage(): PageEntry {
    const page = this.activePage();
    if (!page) throw new ApiError(409, 'The session has no open page.');
    return page;
  }

  onActivePageChanged(listener: (page: PageEntry | undefined) => void): void {
    this.activeChangeListeners.add(listener);
  }

  /** Raw protocol events (Page, Runtime, Network, Log) from every tracked page. */
  onPageEvent(listener: PageEventListener): () => void {
    this.pageEventListeners.add(listener);
    return () => this.pageEventListeners.delete(listener);
  }

  /** Runs for every page attached from now on, before it becomes the active page. */
  onPageAttached(listener: (page: PageEntry) => void | Promise<void>): () => void {
    this.pageAttachedListeners.add(listener);
    return () => this.pageAttachedListeners.delete(listener);
  }

  /**
   * Assigns local files to an `<input type="file">` found by a CSS selector,
   * without opening the file chooser.
   */
  async setFileInputFiles(page: PageEntry, selector: string, files: string[]): Promise<void> {
    const { root } = await this.send<{ root: { nodeId: number } }>(page, 'DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.send<{ nodeId: number }>(page, 'DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new ApiError(404, `No element matches the selector ${JSON.stringify(selector)}.`);
    await this.send(page, 'DOM.setFileInputFiles', { nodeId, files });
  }

  send<T = Record<string, unknown>>(
    page: PageEntry,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    return this.client.send<T>(method, params, page.sessionId, timeoutMs);
  }

  sender(page: PageEntry): PageSend {
    return (method, params) => this.send(page, method, params ?? {});
  }

  async evaluate<T>(
    page: PageEntry,
    expression: string,
    options: { awaitPromise?: boolean; userGesture?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const result = await this.send<{
      result: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      page,
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? false,
        userGesture: options.userGesture ?? false,
      },
      options.timeoutMs,
    );
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Evaluation failed.',
      );
    }
    return result.result.value as T;
  }

  /**
   * Opens a page. Internal pages are used for one-off tool calls: they are
   * hidden from the page list and never become the active page.
   */
  async createPage(requested: string, options: { internal?: boolean } = {}): Promise<PageEntry> {
    const url = assertNavigableUrl(requested);
    const { targetId } = await this.client.send<{ targetId: string }>('Target.createTarget', { url });
    if (options.internal) {
      this.internalTargets.add(targetId);
      if (this.activeTargetId === targetId) this.setActive(this.lastPublicTargetId());
    }
    await this.attach(targetId, url);
    const page = this.pageMap.get(targetId);
    if (!page) throw new Error('The new page closed before it could be used.');
    return page;
  }

  async closePage(page: PageEntry): Promise<void> {
    await this.client.send('Target.closeTarget', { targetId: page.targetId }).catch(() => undefined);
  }

  /**
   * Navigates and waits for the load event. Every address a caller of the API
   * can name ends up here, so this is where it is held to what a session may
   * load: web content, never a local file or a page of the browser itself.
   */
  async navigate(
    page: PageEntry,
    requested: string,
    options: { timeoutMs?: number; partialOnTimeout?: boolean } = {},
  ): Promise<{ timedOut: boolean }> {
    const url = assertNavigableUrl(requested);
    const timeoutMs = options.timeoutMs ?? 30_000;
    const loaded = this.client
      .waitForEvent(
        (event) => event.sessionId === page.sessionId && event.method === 'Page.loadEventFired',
        timeoutMs,
        'the page to load',
      )
      .then(
        () => 'loaded' as const,
        () => 'timeout' as const,
      );
    const result = await this.send<{ errorText?: string; loaderId?: string }>(
      page,
      'Page.navigate',
      { url },
      timeoutMs,
    );
    if (result.errorText && result.errorText !== 'net::ERR_ABORTED') {
      throw new ApiError(422, `Navigation failed: ${result.errorText}`);
    }
    // Same-document navigations have no loader and fire no load event.
    if (!result.loaderId) return { timedOut: false };
    const outcome = await loaded;
    if (outcome === 'timeout' && !options.partialOnTimeout) {
      throw new ApiError(504, 'The page took too long to load.');
    }
    return { timedOut: outcome === 'timeout' };
  }

  async captureScreenshot(
    page: PageEntry,
    options: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean } = {},
  ): Promise<Buffer> {
    const params: Record<string, unknown> = { format: options.format ?? 'png' };
    if (options.quality !== undefined && params['format'] === 'jpeg') params['quality'] = options.quality;
    if (options.fullPage) params['captureBeyondViewport'] = true;
    if (options.fullPage) {
      const metrics = await this.send<{ cssContentSize?: { width: number; height: number } }>(
        page,
        'Page.getLayoutMetrics',
      );
      if (metrics.cssContentSize) {
        params['clip'] = {
          x: 0,
          y: 0,
          width: Math.ceil(metrics.cssContentSize.width),
          height: Math.min(Math.ceil(metrics.cssContentSize.height), 16_384),
          scale: 1,
        };
      }
    }
    const { data } = await this.send<{ data: string }>(page, 'Page.captureScreenshot', params);
    return Buffer.from(data, 'base64');
  }

  // -------------------------------------------------------------- screencast

  /** Subscribes to JPEG frames of the active page. The latest frame is delivered right away. */
  subscribeFrames(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    const active = this.activePage();
    if (this.lastFrame && active && this.lastFrame.targetId === active.targetId) {
      listener(this.lastFrame);
    } else if (active) {
      void this.seedFrame(active, listener);
    }
    void this.syncScreencast();
    return () => {
      this.frameListeners.delete(listener);
      void this.syncScreencast();
    };
  }

  private async seedFrame(page: PageEntry, listener: FrameListener): Promise<void> {
    try {
      const [data, metrics] = await Promise.all([
        this.captureScreenshot(page, { format: 'jpeg', quality: this.options.screencastQuality ?? 70 }),
        this.send<{ cssVisualViewport?: { clientWidth: number; clientHeight: number } }>(
          page,
          'Page.getLayoutMetrics',
        ),
      ]);
      if (!this.frameListeners.has(listener)) return;
      if (this.lastFrame && this.lastFrame.targetId === page.targetId) return;
      listener({
        data,
        targetId: page.targetId,
        timestamp: Date.now(),
        deviceWidth: Math.round(metrics.cssVisualViewport?.clientWidth ?? 0),
        deviceHeight: Math.round(metrics.cssVisualViewport?.clientHeight ?? 0),
      });
    } catch {
      // The page went away; the next active page will produce frames.
    }
  }

  private syncChain: Promise<void> = Promise.resolve();

  /** Start / stop requests are applied one at a time so they cannot interleave. */
  private syncScreencast(): Promise<void> {
    this.syncChain = this.syncChain.then(() => this.applyScreencast()).catch(() => undefined);
    return this.syncChain;
  }

  private async applyScreencast(): Promise<void> {
    if (this.closed) return;
    const wanted = this.frameListeners.size > 0 ? this.activeTargetId : null;
    if (wanted === this.screencastTargetId) return;
    const previous = this.screencastTargetId ? this.pageMap.get(this.screencastTargetId) : undefined;
    this.screencastTargetId = wanted;
    if (previous) await this.send(previous, 'Page.stopScreencast').catch(() => undefined);
    const next = wanted ? this.pageMap.get(wanted) : undefined;
    if (next) {
      await this.send(next, 'Page.startScreencast', {
        format: 'jpeg',
        quality: this.options.screencastQuality ?? 70,
        everyNthFrame: 1,
      }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ events

  private handleEvent(event: CdpEvent): void {
    if (!event.sessionId) {
      switch (event.method) {
        case 'Target.targetCreated': {
          const info = event.params['targetInfo'] as Record<string, unknown>;
          if (this.closeIfOffLimits(info)) break;
          void this.trackTarget(info);
          break;
        }
        case 'Target.targetInfoChanged': {
          const info = event.params['targetInfo'] as Record<string, unknown>;
          if (this.closeIfOffLimits(info)) break;
          const page = this.pageMap.get(String(info['targetId']));
          if (page) {
            page.url = String(info['url'] ?? page.url);
            page.title = String(info['title'] ?? page.title);
          } else {
            void this.trackTarget(info);
          }
          break;
        }
        case 'Target.targetDestroyed':
        case 'Target.targetCrashed':
          this.forget(String(event.params['targetId']));
          break;
        case 'Target.detachedFromTarget': {
          const page = this.bySession.get(String(event.params['sessionId']));
          if (page) this.forget(page.targetId);
          break;
        }
        default:
          break;
      }
      return;
    }
    const page = this.bySession.get(event.sessionId);
    if (!page) return;
    if (event.method === 'Page.screencastFrame') {
      this.handleScreencastFrame(page, event);
      return;
    }
    for (const listener of [...this.pageEventListeners]) {
      try {
        listener(page, event);
      } catch {
        // Listener failures must not affect the session.
      }
    }
  }

  private handleScreencastFrame(page: PageEntry, event: CdpEvent): void {
    void this.send(page, 'Page.screencastFrameAck', { sessionId: event.params['sessionId'] }).catch(() => undefined);
    if (page.targetId !== this.screencastTargetId) return;
    const metadata = (event.params['metadata'] ?? {}) as Record<string, number>;
    const frame: ScreencastFrame = {
      data: Buffer.from(String(event.params['data'] ?? ''), 'base64'),
      targetId: page.targetId,
      timestamp: Date.now(),
      deviceWidth: Math.round(metadata['deviceWidth'] ?? 0),
      deviceHeight: Math.round(metadata['deviceHeight'] ?? 0),
    };
    this.lastFrame = frame;
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch {
        // Keep delivering to the other subscribers.
      }
    }
  }

  /**
   * Closes a page that shows an address no session may be on: a local file or
   * a page of the browser itself. The checks on what callers ask for come
   * first; this one judges where a page actually is, so it also holds for a
   * page that was sent there by its own content or by an extension. Returns
   * true when the page is being closed.
   */
  private closeIfOffLimits(info: Record<string, unknown>): boolean {
    const targetId = String(info['targetId'] ?? '');
    const url = String(info['url'] ?? '');
    // A page that has not committed an address yet reports none.
    if (this.closed || !targetId || info['type'] !== 'page' || url === '') return false;
    // What the browser shows in place of a page that failed to load.
    if (url.startsWith('chrome-error://')) return false;
    if (checkNavigationUrl(url, PROTOCOL_NAVIGATION_SCHEMES).ok) return false;
    if (this.closingTargets.has(targetId)) return true;
    this.closingTargets.add(targetId);
    void (async () => {
      try {
        // A browser exits with its last window, so a blank page is left behind; and a
        // tab the person just opened by hand is replaced by a blank one rather than lost.
        const others = [...this.pageMap.keys()].some((id) => id !== targetId && !this.closingTargets.has(id));
        if (!others || NEW_TAB_PAGES.has(url)) {
          await this.client.send('Target.createTarget', { url: 'about:blank' }).catch(() => undefined);
        }
        await this.client.send('Target.closeTarget', { targetId }).catch(() => undefined);
      } finally {
        this.closingTargets.delete(targetId);
      }
    })();
    return true;
  }

  private trackTarget(info: Record<string, unknown>): Promise<void> {
    const targetId = String(info['targetId'] ?? '');
    const url = String(info['url'] ?? '');
    if (!targetId || info['type'] !== 'page') return Promise.resolve();
    if (INTERNAL_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) return Promise.resolve();
    return this.attach(targetId, url, String(info['title'] ?? ''));
  }

  private attach(targetId: string, url: string, title = ''): Promise<void> {
    // An attach in flight is not usable yet: wait for it rather than for the map entry.
    const running = this.attaching.get(targetId);
    if (running) return running;
    if (this.pageMap.has(targetId)) return Promise.resolve();
    const task = (async () => {
      try {
        const { sessionId } = await this.client.send<{ sessionId: string }>('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        const page: PageEntry = { targetId, sessionId, url, title };
        this.pageMap.set(targetId, page);
        this.bySession.set(sessionId, page);
        const domains = ['Page.enable', 'Runtime.enable'];
        if (this.options.trace) domains.push('Network.enable', 'Log.enable');
        await Promise.all(domains.map((method) => this.send(page, method).catch(() => undefined)));
        for (const listener of [...this.pageAttachedListeners]) await Promise.resolve(listener(page)).catch(() => undefined);
        if (!this.internalTargets.has(targetId)) this.setActive(targetId);
      } catch {
        // The target closed before it could be attached.
      } finally {
        this.attaching.delete(targetId);
      }
    })();
    this.attaching.set(targetId, task);
    return task;
  }

  private forget(targetId: string): void {
    const page = this.pageMap.get(targetId);
    this.internalTargets.delete(targetId);
    if (!page) return;
    this.pageMap.delete(targetId);
    this.bySession.delete(page.sessionId);
    if (this.screencastTargetId === targetId) this.screencastTargetId = null;
    if (this.activeTargetId === targetId) this.setActive(this.lastPublicTargetId());
  }

  private lastPublicTargetId(): string | null {
    const pages = this.pages();
    return pages[pages.length - 1]?.targetId ?? null;
  }

  private setActive(targetId: string | null): void {
    if (this.activeTargetId === targetId) return;
    this.activeTargetId = targetId;
    if (this.lastFrame && this.lastFrame.targetId !== targetId) this.lastFrame = null;
    const page = this.activePage();
    for (const listener of this.activeChangeListeners) listener(page);
    void this.syncScreencast();
    // Subscribers should not have to wait for the new page to repaint.
    if (page && this.frameListeners.size > 0) {
      for (const listener of this.frameListeners) void this.seedFrame(page, listener);
    }
  }
}
