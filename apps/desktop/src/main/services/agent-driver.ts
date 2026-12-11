import type { CdpTransport, DriverExit, DriverLaunchOptions, DriverSession, SessionDriver } from '@bonnie/platform';
import type { Session, WebContents } from 'electron';
import { join } from 'node:path';
import { agentUrlAllowed } from '../../shared/urls';
import type { AppContext } from '../context';
import { agentSession } from '../user-profiles/sessions';
import type { BrowserWindowController } from '../window';
import { NOT_AVAILABLE, forwardedTabParams, sessionDownloadDirAllowed, streamHandleOf, tabCommandRefusal, type TabCommandContext } from './agent-cdp-policy';
import type { DownloadProgress } from './downloads';
import { canonicalPath } from './paths';

/**
 * Session driver backed by a visible Bonnie window. Every agent session gets a window of its
 * own with separate, in-memory storage, so the person at the keyboard can watch and take over
 * while nothing of any user profile is reachable.
 *
 * Electron only exposes a protocol connection per page, so this driver presents the tabs of
 * the window as page targets of a small virtual browser endpoint: the `Target` domain is
 * answered here and everything addressed to a page is forwarded to that tab's debugger.
 * Each client gets a protocol session of its own on every page it attaches to, so enabling or
 * disabling a domain in one client never changes what another one receives.
 */
export class ElectronTabDriver implements SessionDriver {
  readonly name = 'electron-tab';
  readonly capabilities = { newContexts: false, profiles: false, headless: false };

  constructor(private readonly ctx: AppContext) {}

  async launch(options: DriverLaunchOptions): Promise<DriverSession> {
    const ses = agentSession(options.sessionId);
    if (options.proxy) await ses.setProxy({ proxyRules: options.proxy.server });
    const tabSession = new TabSession(this.ctx, ses, options);
    await tabSession.ready();
    this.ctx.log(`agent window opened for session ${options.sessionId}`);
    return tabSession;
  }
}

interface Envelope {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface TabLink {
  tabId: string;
  contents: WebContents;
  attached: boolean;
  /** Target id the browser itself uses for the page; needed to open further sessions on it. */
  realTargetId: string;
}

class TabSession implements DriverSession {
  readonly pid = null;
  readonly window: BrowserWindowController;
  private readonly links = new Map<string, TabLink>();
  private readonly connections = new Set<Connection>();
  private readonly exitListeners = new Set<(exit: DriverExit) => void>();
  private closed = false;
  /** Directories whose files a client may attach to file inputs of this session. */
  readonly uploadDirs: readonly string[];
  /** Where downloads of this session are saved. */
  private downloadDir: string;

  constructor(
    private readonly ctx: AppContext,
    private readonly ses: Session,
    private readonly options: DriverLaunchOptions,
  ) {
    // Files the platform received for this session live below its work directory.
    this.uploadDirs = [join(options.workDir, 'uploads'), join(options.workDir, 'agent-files')];
    this.downloadDir = join(options.workDir, 'downloads');
    this.window = ctx.openWindow({
      owner: {
        kind: 'agent',
        id: options.sessionId,
        session: ses,
        downloads: {
          record: false,
          directory: () => this.downloadDir,
          observe: (progress) => {
            for (const connection of this.connections) connection.download(progress);
          },
        },
      },
      urls: ['about:blank'],
    });
    const { width, height } = options.viewport;
    if (options.fullscreen) this.window.win.maximize();
    else this.window.win.setContentSize(Math.max(520, width), Math.max(380, height + 52));
    this.window.onTabEvent((event) => {
      if (event.type === 'window-closed') {
        this.finish();
        return;
      }
      if (event.type === 'removed') {
        const targetId = this.links.get(event.tabId)?.realTargetId;
        this.links.delete(event.tabId);
        if (targetId) for (const connection of this.connections) connection.tabRemoved(event.tabId, targetId);
      } else if (event.type === 'added') {
        void this.announce(event.tabId);
      } else if (this.links.get(event.tabId)?.realTargetId) {
        for (const connection of this.connections) connection.tabChanged(event.tabId);
      }
    });
  }

  /** Resolves once the first tab can take protocol commands. */
  async ready(): Promise<void> {
    await Promise.all(this.window.tabSummaries().map((tab) => this.attach(tab.id)));
  }

  /** A tab becomes a target only after its debugger is attached and its real target id is known. */
  private async announce(tabId: string): Promise<void> {
    try {
      await this.attach(tabId);
    } catch {
      return;
    }
    for (const connection of this.connections) connection.tabAdded(tabId);
  }

  tabFor(targetId: string): string | null {
    for (const link of this.links.values()) if (link.realTargetId === targetId) return link.tabId;
    return null;
  }

  // ------------------------------------------------------------ driver API

  async connect(path?: string): Promise<CdpTransport> {
    if (this.closed) throw new Error('The session window is closed.');
    const pageId = path ? /\/devtools\/page\/([^/?#]+)/.exec(path)?.[1] : undefined;
    const rootTab = pageId ? this.tabFor(pageId) : null;
    if (pageId && !rootTab) throw new Error(`Unknown page: ${pageId}`);
    const connection = new Connection(this, rootTab);
    this.connections.add(connection);
    if (rootTab) await connection.openRoot();
    return connection;
  }

  async version(): Promise<Record<string, unknown>> {
    return {
      Browser: `Bonnie/${process.versions.chrome}`,
      'Protocol-Version': '1.3',
      'User-Agent': this.ses.getUserAgent(),
      'V8-Version': process.versions.v8,
    };
  }

  async targets(): Promise<Array<Record<string, unknown>>> {
    return this.tabIds().map((tabId) => {
      const info = this.info(tabId)!;
      return { id: info['targetId'], type: 'page', title: info['title'], url: info['url'] };
    });
  }

  onExit(listener: (exit: DriverExit) => void): void {
    this.exitListeners.add(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const link of this.links.values()) {
      try {
        if (link.attached && !link.contents.isDestroyed()) link.contents.debugger.detach();
      } catch {
        /* already detached */
      }
    }
    for (const connection of [...this.connections]) connection.close();
    if (!this.window.win.isDestroyed()) this.window.win.destroy();
    await this.ses.clearStorageData().catch(() => undefined);
    this.ctx.log(`agent window closed for session ${this.options.sessionId}`);
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    for (const connection of [...this.connections]) connection.close();
    for (const listener of this.exitListeners) listener({ code: 0, signal: null });
    void this.ses.clearStorageData().catch(() => undefined);
  }

  // ------------------------------------------------------- used by Connection

  /**
   * Takes the download directory a client asks for when it is one of this session: below its
   * work directory, the directory the platform keeps for its downloads, or a volume. Any other
   * directory is not taken and downloads keep going where they went before.
   */
  setDownloadDirectory(behavior: unknown, downloadPath: unknown): void {
    if ((behavior !== 'allow' && behavior !== 'allowAndName') || typeof downloadPath !== 'string' || !downloadPath) return;
    if (sessionDownloadDirAllowed(downloadPath, { workDir: this.options.workDir, sessionId: this.options.sessionId })) this.downloadDir = canonicalPath(downloadPath);
    else this.ctx.log(`agent session ${this.options.sessionId}: a download directory that is not of this session was not taken`);
  }

  drop(connection: Connection): void {
    this.connections.delete(connection);
  }

  tabIds(): string[] {
    return this.window
      .tabSummaries()
      .map((tab) => tab.id)
      .filter((id) => Boolean(this.links.get(id)?.realTargetId));
  }

  info(tabId: string): Record<string, unknown> | null {
    const tab = this.window.tabSummaries().find((t) => t.id === tabId);
    const link = this.links.get(tabId);
    if (!tab || !link?.realTargetId) return null;
    return {
      targetId: link.realTargetId,
      type: 'page',
      title: tab.title,
      url: tab.url,
      attached: this.links.get(tabId)?.attached ?? false,
      canAccessOpener: false,
      browserContextId: 'default',
    };
  }

  browserInfo(): Record<string, unknown> {
    return { protocolVersion: '1.3', product: `Chrome/${process.versions.chrome}`, revision: '', userAgent: this.ses.getUserAgent(), jsVersion: process.versions.v8 };
  }

  /** Attaches the debugger to a tab once; later calls reuse it. */
  attach(tabId: string): Promise<TabLink> {
    const existing = this.links.get(tabId);
    if (existing?.attached && existing.realTargetId) return Promise.resolve(existing);
    let pending = this.attaching.get(tabId);
    if (!pending) {
      pending = this.attachNow(tabId).finally(() => this.attaching.delete(tabId));
      this.attaching.set(tabId, pending);
    }
    return pending;
  }

  private readonly attaching = new Map<string, Promise<TabLink>>();

  private async attachNow(tabId: string): Promise<TabLink> {
    const contents = this.window.tabWebContents(tabId);
    if (!contents || contents.isDestroyed()) throw new Error(`No target with given id found: ${tabId}`);
    const link: TabLink = { tabId, contents, attached: false, realTargetId: '' };
    contents.debugger.attach('1.3');
    link.attached = true;
    contents.debugger.on('message', (_event, method: string, params: Record<string, unknown>, sessionId?: string) => {
      for (const connection of this.connections) connection.fromTab(tabId, method, params, sessionId || undefined);
    });
    contents.debugger.on('detach', () => {
      link.attached = false;
    });
    const self = (await contents.debugger.sendCommand('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
    link.realTargetId = self.targetInfo.targetId;
    this.links.set(tabId, link);
    return link;
  }

  /** Opens one more protocol session on a tab and returns its id. */
  async openSession(tabId: string): Promise<string> {
    const link = await this.attach(tabId);
    const result = (await link.contents.debugger.sendCommand('Target.attachToTarget', { targetId: link.realTargetId, flatten: true })) as { sessionId: string };
    return result.sessionId;
  }

  closeSession(tabId: string, sessionId: string): void {
    const link = this.links.get(tabId);
    if (!link?.attached || link.contents.isDestroyed()) return;
    void link.contents.debugger.sendCommand('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }

  async command(tabId: string, method: string, params: Record<string, unknown> | undefined, sessionId: string): Promise<unknown> {
    const link = await this.attach(tabId);
    return link.contents.debugger.sendCommand(method, params ?? {}, sessionId);
  }

  async createTab(url: string, background: boolean): Promise<string> {
    const tabId = this.window.addTab(url || 'about:blank', { background });
    return (await this.attach(tabId)).realTargetId;
  }

  closeTab(tabId: string): void {
    // Closing the last tab closes the window, which ends the session.
    this.window.closeTab(tabId);
  }

  activateTab(tabId: string): void {
    this.window.activate(tabId);
  }

  windowBounds(): Record<string, unknown> {
    const bounds = this.window.win.getBounds();
    return { left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height, windowState: this.window.win.isMaximized() ? 'maximized' : 'normal' };
  }
}

/** One protocol client. In page mode (`rootTab` set) messages without a session go to that tab. */
class Connection implements CdpTransport {
  /** Stream handles returned to this client by its own commands; the only ones it may read. */
  private readonly streams = new Set<string>();
  private readonly messageListeners = new Set<(message: string) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly sessionToTab = new Map<string, string>();
  private readonly tabToSession = new Map<string, string>();
  private readonly childToTab = new Map<string, string>();
  private rootSession: string | null = null;
  private discover = false;
  private autoAttach = false;
  private downloadEvents = false;
  private closed = false;

  constructor(
    private readonly owner: TabSession,
    private readonly rootTab: string | null,
  ) {}

  // ------------------------------------------------------------- transport

  send(message: string): void {
    if (this.closed) return;
    let envelope: Envelope;
    try {
      envelope = JSON.parse(message) as Envelope;
    } catch {
      return;
    }
    if (typeof envelope.id !== 'number' || typeof envelope.method !== 'string') return;
    const { id, sessionId } = envelope;
    this.dispatch(envelope).then(
      (result) => this.emit({ id, result: result ?? {}, ...(sessionId ? { sessionId } : {}) }),
      (error: unknown) =>
        this.emit({
          id,
          error: { code: (error as { code?: number }).code ?? -32000, message: error instanceof Error ? error.message : String(error) },
          ...(sessionId ? { sessionId } : {}),
        }),
    );
  }

  onMessage(listener: (message: string) => void): void {
    this.messageListeners.add(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.owner.drop(this);
    for (const [sessionId, tabId] of this.sessionToTab) this.owner.closeSession(tabId, sessionId);
    for (const listener of this.closeListeners) listener();
  }

  private emit(payload: Record<string, unknown>): void {
    if (this.closed) return;
    const text = JSON.stringify(payload);
    for (const listener of this.messageListeners) listener(text);
  }

  // -------------------------------------------------------------- routing

  private async dispatch(envelope: Envelope): Promise<unknown> {
    const method = envelope.method!;
    const params = envelope.params;
    if (envelope.sessionId) {
      const tabId = this.sessionToTab.get(envelope.sessionId) ?? this.childToTab.get(envelope.sessionId);
      if (!tabId) throw protocolError(-32001, 'Session with given id not found.');
      return this.tabCommand(tabId, method, params, envelope.sessionId);
    }
    if (this.rootTab) {
      // Checked before the session is opened, so a refused command never touches the page.
      this.checkTabCommand(method, params);
      return this.tabCommand(this.rootTab, method, params, await this.openRoot());
    }
    return this.browserCommand(method, typeof params === 'object' && params !== null && !Array.isArray(params) ? params : {});
  }

  /** Throws the protocol error a client gets for a command that is not open to agent sessions. */
  private checkTabCommand(method: string, params: unknown): TabCommandContext {
    const context: TabCommandContext = { uploadDirs: this.owner.uploadDirs, streams: this.streams };
    const refused = tabCommandRefusal(method, params, context);
    if (refused) throw protocolError(-32601, refused);
    return context;
  }

  /** Forwards a command to a page, after the filter every page command goes through. */
  private async tabCommand(tabId: string, method: string, params: Record<string, unknown> | undefined, sessionId: string): Promise<unknown> {
    const context = this.checkTabCommand(method, params);
    let forwarded: Record<string, unknown> | undefined;
    try {
      forwarded = forwardedTabParams(method, params, context);
    } catch (error) {
      throw protocolError(-32601, error instanceof Error ? error.message : String(error));
    }
    const result = await this.owner.command(tabId, method, forwarded, sessionId);
    const stream = streamHandleOf(method, result);
    if (stream) this.streams.add(stream);
    if (method === 'IO.close' && typeof params?.['handle'] === 'string') this.streams.delete(params['handle']);
    return result;
  }

  private async browserCommand(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'Browser.getVersion':
        return this.owner.browserInfo();
      case 'Browser.close':
        setImmediate(() => void this.owner.close());
        return {};
      case 'Browser.getWindowForTarget':
        return { windowId: 1, bounds: this.owner.windowBounds() };
      case 'Browser.setWindowBounds':
      case 'Security.setIgnoreCertificateErrors':
        return {};
      case 'Browser.setDownloadBehavior':
        // Downloads stay inside the data of the agent platform; a directory elsewhere is not taken.
        this.downloadEvents = params['eventsEnabled'] === true;
        this.owner.setDownloadDirectory(params['behavior'], params['downloadPath']);
        return {};
      case 'Target.setDiscoverTargets':
        this.discover = params['discover'] !== false;
        if (this.discover) for (const tabId of this.owner.tabIds()) this.emit({ method: 'Target.targetCreated', params: { targetInfo: this.owner.info(tabId) } });
        return {};
      case 'Target.getTargets':
        return { targetInfos: this.owner.tabIds().map((tabId) => this.owner.info(tabId)) };
      case 'Target.getTargetInfo': {
        const targetId = typeof params['targetId'] === 'string' ? params['targetId'] : null;
        if (!targetId) return { targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
        const info = this.owner.info(this.owner.tabFor(targetId) ?? '');
        if (!info) throw protocolError(-32602, 'No target with given id found');
        return { targetInfo: info };
      }
      case 'Target.getBrowserContexts':
        return { browserContextIds: [] };
      case 'Target.setAutoAttach':
        this.autoAttach = params['autoAttach'] === true;
        if (this.autoAttach) for (const tabId of this.owner.tabIds()) await this.attachTab(tabId);
        return {};
      case 'Target.attachToTarget': {
        const tabId = this.owner.tabFor(String(params['targetId'] ?? ''));
        if (!tabId) throw protocolError(-32602, 'No target with given id found');
        return { sessionId: await this.attachTab(tabId) };
      }
      case 'Target.detachFromTarget': {
        const sessionId = String(params['sessionId'] ?? '');
        const tabId = this.sessionToTab.get(sessionId);
        if (!tabId) throw protocolError(-32602, 'No session with given id');
        this.forget(tabId);
        this.owner.closeSession(tabId, sessionId);
        this.emit({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: this.owner.info(tabId)?.['targetId'] } });
        return {};
      }
      case 'Target.createTarget': {
        const url = params['url'] === undefined || params['url'] === '' ? 'about:blank' : params['url'];
        if (!agentUrlAllowed(url)) throw protocolError(-32602, `'Target.createTarget' ${NOT_AVAILABLE}: this address cannot be opened.`);
        return { targetId: await this.owner.createTab(String(url), params['background'] === true) };
      }
      case 'Target.closeTarget': {
        const tabId = this.owner.tabFor(String(params['targetId'] ?? ''));
        if (!tabId) throw protocolError(-32602, 'No target with given id found');
        setImmediate(() => this.owner.closeTab(tabId));
        return { success: true };
      }
      case 'Target.activateTarget':
        this.owner.activateTab(this.owner.tabFor(String(params['targetId'] ?? '')) ?? '');
        return {};
      default:
        throw protocolError(-32601, `'${method}' is not available on this session driver`);
    }
  }

  /** Page mode: the session every message without a session id goes to. */
  async openRoot(): Promise<string> {
    if (this.rootSession) return this.rootSession;
    this.rootSession = await this.attachTab(this.rootTab!);
    return this.rootSession;
  }

  private readonly attaching = new Map<string, Promise<string>>();

  private attachTab(tabId: string): Promise<string> {
    const known = this.tabToSession.get(tabId);
    if (known) return Promise.resolve(known);
    let pending = this.attaching.get(tabId);
    if (!pending) {
      pending = this.owner
        .openSession(tabId)
        .then((sessionId) => {
          this.tabToSession.set(tabId, sessionId);
          this.sessionToTab.set(sessionId, tabId);
          if (!this.rootTab) {
            this.emit({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { ...this.owner.info(tabId), attached: true }, waitingForDebugger: false } });
          }
          return sessionId;
        })
        .finally(() => this.attaching.delete(tabId));
      this.attaching.set(tabId, pending);
    }
    return pending;
  }

  private forget(tabId: string): void {
    const sessionId = this.tabToSession.get(tabId);
    if (sessionId) this.sessionToTab.delete(sessionId);
    this.tabToSession.delete(tabId);
    for (const [child, owner] of this.childToTab) if (owner === tabId) this.childToTab.delete(child);
  }

  // ------------------------------------------------------ events from tabs

  fromTab(tabId: string, method: string, params: Record<string, unknown>, sessionId?: string): void {
    // Events without a session belong to the driver's own bookkeeping connection.
    if (!sessionId) return;
    const own = this.sessionToTab.has(sessionId);
    if (!own && !this.childToTab.has(sessionId)) return;
    if (method === 'Target.attachedToTarget' && typeof params['sessionId'] === 'string') this.childToTab.set(params['sessionId'], tabId);
    if (method === 'Target.detachedFromTarget' && typeof params['sessionId'] === 'string') this.childToTab.delete(params['sessionId']);
    if (sessionId === this.rootSession) this.emit({ method, params });
    else this.emit({ method, params, sessionId });
  }

  /** Download progress of the session, for browser-level clients that asked for it. */
  download(progress: DownloadProgress): void {
    if (this.rootTab || !this.downloadEvents) return;
    if (progress.state === 'started') {
      this.emit({ method: 'Browser.downloadWillBegin', params: { frameId: '', guid: progress.id, url: progress.url, suggestedFilename: progress.filename } });
      return;
    }
    const state = progress.state === 'completed' ? 'completed' : progress.state === 'cancelled' ? 'canceled' : 'inProgress';
    this.emit({ method: 'Browser.downloadProgress', params: { guid: progress.id, totalBytes: progress.totalBytes, receivedBytes: progress.receivedBytes, state } });
  }

  tabAdded(tabId: string): void {
    if (this.rootTab) return;
    if (this.discover) this.emit({ method: 'Target.targetCreated', params: { targetInfo: this.owner.info(tabId) } });
    if (this.autoAttach) void this.attachTab(tabId).catch(() => undefined);
  }

  tabChanged(tabId: string): void {
    if (this.rootTab || !this.discover) return;
    const info = this.owner.info(tabId);
    if (info) this.emit({ method: 'Target.targetInfoChanged', params: { targetInfo: info } });
  }

  tabRemoved(tabId: string, targetId: string): void {
    if (this.rootTab === tabId) {
      this.close();
      return;
    }
    const sessionId = this.tabToSession.get(tabId);
    this.forget(tabId);
    if (sessionId) this.emit({ method: 'Target.detachedFromTarget', params: { sessionId, targetId } });
    if (this.discover) this.emit({ method: 'Target.targetDestroyed', params: { targetId } });
  }
}

function protocolError(code: number, message: string): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}
