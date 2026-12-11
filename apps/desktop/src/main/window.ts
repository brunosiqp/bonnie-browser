import {
  BaseWindow,
  Menu,
  WebContentsView,
  app,
  clipboard,
  dialog,
  nativeTheme,
  shell,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  type Input,
  type MenuItemConstructorOptions,
  type Session,
  type WebContents,
  type WebPreferences,
  type WindowOpenHandlerResponse,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  NEWTAB_URL,
  type InternalPage,
  type Rect,
  type SidebarItem,
  type SidebarPanel,
  type TabGroup,
  type TabState,
  type UiCommand,
  type UiEvent,
  type WindowState,
} from '../shared/types';
import { newWindowStorage } from '../shared/link-windows';
import { OpenLimiter, blockedPopupsMessage } from '../shared/open-limiter';
import { agentShortcutAllowed } from '../shared/shortcuts';
import { formatOrigin, originParts, pageSecurity, parsePopupFeatures } from '../shared/popup';
import { agentUrlAllowed, isInternalAddress, pageOpenUrlAllowed } from '../shared/urls';
import { fullscreenHintText, pointerLockHintText } from '../shared/fullscreen-hint';
import { FullscreenHint, exitHtmlFullscreen, releasePointerLock } from './fullscreen-hint';
import { resolveInput } from './input';
import { internalUrl, isInternalUrl } from './internal';
import type { AppContext } from './context';
import { guardInternalNavigation, mainFrameOrigin } from './page-guards';
import { PopupWindow } from './popup-window';
import type { DownloadPolicy } from './services/downloads';

/** Image formats that cannot carry script, the only `data:` addresses opened from a page menu. */
const PLAIN_IMAGE_DATA = /^data:image\/(png|jpeg|gif|webp|avif|bmp)[;,]/i;

interface Tab {
  id: string;
  view: WebContentsView | null;
  url: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  pinned: boolean;
  muted: boolean;
  audible: boolean;
  groupId: string | null;
  lastActive: number;
  thumbnail: string | null;
  zoom: number;
  /** True while the page of the tab is in HTML full screen. */
  htmlFullscreen: boolean;
  /** True from the moment the page was given the mouse pointer until Esc or a new document. */
  pointerLock: boolean;
}

export interface SavedTab {
  url: string;
  title: string;
  pinned: boolean;
  groupId: string | null;
}

export interface SavedWindow {
  tabs: SavedTab[];
  groups: TabGroup[];
  active: number;
  bounds?: Rect;
  maximized?: boolean;
}

export interface WindowOptions {
  isPrivate?: boolean;
  /** For a private window: the private session to stay in, instead of a fresh one. */
  privateSession?: Session;
  urls?: string[];
  restore?: SavedWindow;
  /** Marks a window driven by an agent session; it gets its own storage and never touches personal data. */
  agent?: { id: string; session: Session; downloads?: DownloadPolicy };
}

export type TabEvent = { type: 'added' | 'removed' | 'changed'; tabId: string } | { type: 'window-closed' };

const SUSPEND_AFTER_MS = 30 * 60 * 1000;

/** Toggles a distraction-free reading view built from the main article content. */
const READER_SCRIPT = `(() => {
  const existing = document.getElementById('bonnie-reader');
  if (existing) { existing.remove(); document.documentElement.style.overflow = ''; return false; }
  const candidates = [...document.querySelectorAll('article, main, [role="main"], .post, .article, .content, #content, body')];
  const score = (el) => [...el.querySelectorAll('p')].reduce((n, p) => n + p.innerText.length, 0);
  const best = candidates.sort((a, b) => score(b) - score(a))[0];
  if (!best) return false;
  const host = document.createElement('div');
  host.id = 'bonnie-reader';
  const root = host.attachShadow({ mode: 'closed' });
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const style = document.createElement('style');
  style.textContent = ':host{all:initial;position:fixed;inset:0;z-index:2147483647;overflow:auto;background:' + (dark ? '#1c1c1e' : '#fbfaf7') + ';color:' + (dark ? '#e8e8ea' : '#1d1d1f') + ';font:19px/1.7 Georgia,Cambria,serif}' +
    'main{max-width:680px;margin:0 auto;padding:64px 28px 120px}h1{font:650 34px/1.2 system-ui,sans-serif;letter-spacing:-.02em;margin:0 0 28px}' +
    'h2,h3{font-family:system-ui,sans-serif;line-height:1.3;margin:1.6em 0 .5em}img,video,figure{max-width:100%;height:auto;border-radius:8px}' +
    'a{color:inherit}pre,code{font:14px/1.5 ui-monospace,Consolas,monospace}pre{overflow:auto;padding:14px;border-radius:8px;background:rgba(127,127,127,.14)}blockquote{margin:1em 0;padding-left:18px;border-left:3px solid rgba(127,127,127,.4)}';
  const main = document.createElement('main');
  const title = document.createElement('h1');
  title.textContent = document.title;
  const clone = best.cloneNode(true);
  clone.querySelectorAll('script,style,nav,aside,footer,header,form,iframe,button,[aria-hidden="true"],.ad,.ads,.advert,.share,.social,.comments').forEach((n) => n.remove());
  clone.querySelectorAll('*').forEach((n) => { n.removeAttribute('style'); n.removeAttribute('class'); });
  main.append(title, clone);
  root.append(style, main);
  document.documentElement.append(host);
  document.documentElement.style.overflow = 'hidden';
  return true;
})()`;

const PIP_SCRIPT = `(() => {
  if (document.pictureInPictureElement) return document.exitPictureInPicture();
  const videos = [...document.querySelectorAll('video')].filter((v) => v.readyState > 0);
  const video = videos.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (video) { video.disablePictureInPicture = false; return video.requestPictureInPicture(); }
})()`;
const MAX_CLOSED = 25;

export class BrowserWindowController {
  readonly win: BaseWindow;
  readonly ui: WebContentsView;
  readonly isPrivate: boolean;
  readonly agentId: string | null;
  private readonly tabListeners = new Set<(event: TabEvent) => void>();
  private readonly session: Session;
  private tabs: Tab[] = [];
  /** Windows opened by pages of this window with `window.open`, by id. */
  private readonly popups = new Map<string, PopupWindow>();
  private groups: TabGroup[] = [];
  private activeId: string | null = null;
  private closed: SavedTab[] = [];
  private insets = { left: 0, top: 52, right: 0, bottom: 0 };
  private radius = 0;
  private overlay = false;
  private uiReady = false;
  private stateTimer: NodeJS.Timeout | null = null;
  private readonly suspendTimer: NodeJS.Timeout;
  /** Limits on the tabs and popups pages of this window open by themselves. */
  private readonly openLimiter = new OpenLimiter();
  private readonly fullscreenHint: FullscreenHint;

  constructor(
    private readonly ctx: AppContext,
    options: WindowOptions = {},
  ) {
    this.agentId = options.agent?.id ?? null;
    this.isPrivate = (options.isPrivate ?? false) || this.agentId !== null;
    this.session = options.agent
      ? ctx.adoptSession(options.agent.session, options.agent.downloads)
      : this.isPrivate
        ? (options.privateSession ?? ctx.createPrivateSession())
        : ctx.profileSession();
    const bounds = options.restore?.bounds;
    this.win = new BaseWindow({
      width: bounds?.width ?? 1320,
      height: bounds?.height ?? 860,
      ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
      minWidth: 520,
      minHeight: 380,
      title: 'Bonnie',
      show: false,
      titleBarStyle: 'hidden',
      backgroundMaterial: ctx.translucent ? 'mica' : 'none',
      backgroundColor: ctx.translucent ? '#00000000' : nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f2f2f4',
      icon: ctx.iconPath,
    });
    this.ui = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, '../preload/ui.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        transparent: true,
      },
    });
    this.ui.setBackgroundColor('#00000000');
    this.win.contentView.addChildView(this.ui);
    this.fullscreenHint = new FullscreenHint(this.win, {
      returnFocus: () => {
        const contents = this.activeWebContents();
        if (contents && !contents.isDestroyed()) contents.focus();
      },
      escape: () => {
        const tab = this.active();
        const contents = tab?.view?.webContents;
        if (!tab || !contents || contents.isDestroyed()) return;
        if (tab.pointerLock) {
          tab.pointerLock = false;
          releasePointerLock(contents);
          if (!tab.htmlFullscreen) this.fullscreenHint.hide();
        }
        if (tab.htmlFullscreen) exitHtmlFullscreen(contents, this.win);
      },
    });
    this.layout();
    const devServer = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'];
    if (devServer) void this.ui.webContents.loadURL(`${devServer}/index.html`);
    else void this.ui.webContents.loadFile(join(__dirname, '../renderer/index.html'));
    this.ui.webContents.on('before-input-event', (event, input) => {
      if (this.handleShortcut(input)) event.preventDefault();
    });
    this.ui.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.ui.webContents.on('will-navigate', (event) => event.preventDefault());

    this.win.on('resize', () => this.layout());
    for (const name of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'focus', 'blur'] as const) {
      this.win.on(name as 'focus', () => {
        this.layout();
        this.pushState();
      });
    }
    this.win.on('closed', () => {
      clearInterval(this.suspendTimer);
      this.fullscreenHint.hide();
      for (const popup of [...this.popups.values()]) popup.close();
      for (const tab of this.tabs) tab.view?.webContents.close();
      this.ui.webContents.close();
      this.emitTab({ type: 'window-closed' });
      ctx.windowClosed(this);
    });
    this.suspendTimer = setInterval(() => this.suspendIdleTabs(), 60_000);

    if (options.restore && options.restore.tabs.length > 0) {
      this.groups = options.restore.groups ?? [];
      options.restore.tabs.forEach((saved, index) => {
        const active = index === options.restore!.active;
        this.addTab(saved.url, { background: !active, pinned: saved.pinned, groupId: saved.groupId, title: saved.title, lazy: !active });
      });
      if (!this.activeId) this.activate(this.tabs[0]!.id);
      if (options.restore.maximized) this.win.maximize();
    } else {
      const urls = options.urls && options.urls.length > 0 ? options.urls : [NEWTAB_URL];
      for (const url of urls) this.addTab(url);
    }
    this.win.show();
  }

  // ---------------------------------------------------------------- state

  snapshot(): SavedWindow {
    return {
      tabs: this.tabs.map((t) => ({ url: t.url, title: t.title, pinned: t.pinned, groupId: t.groupId })),
      groups: this.groups,
      active: Math.max(0, this.tabs.findIndex((t) => t.id === this.activeId)),
      bounds: this.win.getNormalBounds(),
      maximized: this.win.isMaximized(),
    };
  }

  private tabState(tab: Tab): TabState {
    const wc = tab.view?.webContents;
    const url = tab.url;
    const security = pageSecurity(url);
    return {
      id: tab.id,
      url,
      displayUrl: url === NEWTAB_URL || url === 'about:blank' ? '' : url,
      title: tab.title || url,
      favicon: tab.favicon,
      loading: tab.loading,
      canGoBack: wc?.navigationHistory.canGoBack() ?? false,
      canGoForward: wc?.navigationHistory.canGoForward() ?? false,
      pinned: tab.pinned,
      muted: tab.muted,
      audible: tab.audible,
      suspended: tab.view === null,
      groupId: tab.groupId,
      security,
      zoom: tab.zoom,
      bookmarked: this.ctx.data.isBookmarked(url),
    };
  }

  state(): WindowState {
    return {
      windowId: this.win.id,
      tabs: this.tabs.map((t) => this.tabState(t)),
      groups: this.groups,
      activeTabId: this.activeId,
      isPrivate: this.isPrivate,
      agentSession: this.agentId,
      maximized: this.win.isMaximized(),
      fullscreen: this.win.isFullScreen(),
      focused: this.win.isFocused(),
      theme: this.ctx.theme(),
      settings: this.ctx.settings(),
      closedTabs: this.closed.length,
      profile: this.ctx.profile(),
    };
  }

  send(event: UiEvent): void {
    if (!this.ui.webContents.isDestroyed()) this.ui.webContents.send('bonnie:event', event);
  }

  pushState(): void {
    if (!this.uiReady || this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      if (this.win.isDestroyed()) return;
      this.send({ type: 'state', state: this.state() });
      this.ctx.scheduleSessionSave();
    }, 16);
  }

  // --------------------------------------------------------------- layout

  private layout(): void {
    if (this.win.isDestroyed()) return;
    const { width, height } = this.win.getContentBounds();
    this.ui.setBounds({ x: 0, y: 0, width, height });
    this.fullscreenHint.layout();
    const tab = this.active();
    if (!tab?.view) return;
    if (this.win.isFullScreen() && this.insets.top === 0) {
      tab.view.setBounds({ x: 0, y: 0, width, height });
      return;
    }
    tab.view.setBounds({
      x: this.insets.left,
      y: this.insets.top,
      width: Math.max(0, width - this.insets.left - this.insets.right),
      height: Math.max(0, height - this.insets.top - this.insets.bottom),
    });
    tab.view.setBorderRadius(this.radius);
  }

  private setContentBounds(bounds: Rect, radius = 0): void {
    const { width, height } = this.win.getContentBounds();
    this.insets = {
      left: Math.round(bounds.x),
      top: Math.round(bounds.y),
      right: Math.max(0, Math.round(width - bounds.x - bounds.width)),
      bottom: Math.max(0, Math.round(height - bounds.y - bounds.height)),
    };
    this.radius = radius;
    this.layout();
  }

  private setOverlay(on: boolean): void {
    this.overlay = on;
    const tab = this.active();
    if (on) this.win.contentView.addChildView(this.ui);
    else if (tab?.view) this.win.contentView.addChildView(tab.view);
    this.fullscreenHint.raise();
  }

  // ----------------------------------------------------------------- tabs

  private active(): Tab | undefined {
    return this.tabs.find((t) => t.id === this.activeId);
  }

  private find(id: string): Tab | undefined {
    return this.tabs.find((t) => t.id === id);
  }

  /**
   * True for the browser chrome and the tabs of this window. Popup windows are left out on
   * purpose: the privileged page bridge and autofill never trust a page inside a popup.
   */
  /**
   * A page of this window was given the mouse pointer: the window says which site holds it and
   * how to get it back. A popup keeps its address strip in view and shows no notice.
   */
  pointerLockStarted(contents: WebContents): void {
    const tab = this.tabs.find((t) => t.view?.webContents === contents);
    if (!tab || contents.isDestroyed()) return;
    tab.pointerLock = true;
    // In full screen the notice already on screen names the site and the same key.
    if (tab.id === this.activeId && !tab.htmlFullscreen) this.fullscreenHint.show(pointerLockHintText(contents.getURL(), mainFrameOrigin(contents)));
  }

  ownsWebContents(contents: WebContents): boolean {
    return this.ui.webContents === contents || this.tabs.some((t) => t.view?.webContents === contents);
  }

  ownsWebContentsId(id: number): boolean {
    return this.tabs.some((t) => t.view?.webContents.id === id);
  }

  sendToInternalPages(event: { type: string; [key: string]: unknown }): void {
    for (const tab of this.tabs) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && isInternalUrl(wc.getURL())) wc.send('bonnie:page-event', event);
    }
  }

  onTabEvent(listener: (event: TabEvent) => void): void {
    this.tabListeners.add(listener);
  }

  private emitTab(event: TabEvent): void {
    for (const listener of this.tabListeners) listener(event);
  }

  /** Every page of this window that a session driver can address: its tabs, then its popup windows. */
  tabSummaries(): { id: string; url: string; title: string }[] {
    return [
      ...this.tabs.map((t) => ({ id: t.id, url: t.url, title: t.title })),
      ...[...this.popups.values()].map((p) => ({ id: p.id, url: p.url(), title: p.title() })),
    ];
  }

  /** The page of a tab or popup, loading it first when it was suspended. */
  tabWebContents(id: string): WebContents | null {
    const popup = this.popups.get(id);
    if (popup) return popup.contents.isDestroyed() ? null : popup.contents;
    const tab = this.find(id);
    if (!tab) return null;
    this.wake(tab);
    return tab.view?.webContents ?? null;
  }

  activeTabId(): string | null {
    return this.activeId;
  }

  activeWebContents(): WebContents | null {
    return this.active()?.view?.webContents ?? null;
  }

  /** Web preferences of every page of this window, in a tab or in a popup alike. */
  private pagePreferences(): WebPreferences {
    return {
      session: this.session,
      preload: join(__dirname, '../preload/page.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
    };
  }

  /**
   * Decides what `window.open` does. A request for a real popup gets a window composed by the
   * browser (address strip on top, page below) that keeps `window.opener`; everything else
   * opens as a tab. `tab` is the opening tab, or null when a popup opens another window.
   */
  private handleWindowOpen(details: HandlerDetails, tab: Tab | null, opener: WebContents): WindowOpenHandlerResponse {
    const { url, disposition } = details;
    const openerUrl = opener.isDestroyed() ? '' : opener.getURL();
    // An agent session stays on the web; a web page opens web addresses only; the browser's
    // own pages may also open each other.
    const allowed = this.agentId ? agentUrlAllowed(url) : pageOpenUrlAllowed(url) || (isInternalAddress(openerUrl) && isInternalAddress(url));
    const popup = disposition === 'new-window' && allowed;
    if (!allowed && !this.agentId) return { action: 'deny' };

    // The request carries no sign of a click, so every opener gets an allowance instead:
    // a few popup windows at a time and a bounded number of openings per period.
    // A popup spends the allowance of the tab its chain started from.
    const openingPopup = tab ? undefined : [...this.popups.values()].find((p) => p.contents === opener);
    const openerId = openingPopup?.openerId ?? opener.id;
    const live = [...this.popups.values()].filter((p) => p.openerId === openerId).length;
    if (this.openLimiter.request(openerId, popup, live, Date.now(), this.popups.size) !== 'allow') {
      if (this.openLimiter.shouldAnnounce(openerId)) this.send({ type: 'toast', message: blockedPopupsMessage(formatOrigin(originParts(openerUrl))) });
      return { action: 'deny' };
    }
    if (popup) {
      return {
        action: 'allow',
        // The popup is closed with this window, not when the opening tab navigates or closes.
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: this.pagePreferences() },
        createWindow: (options) => this.openPopup(options, details.features, openerId),
      };
    }
    // An address an agent session may not open becomes a blank tab (see `addTab`).
    this.addTab(url, { background: disposition === 'background-tab', ...(tab ? { after: tab.id, groupId: tab.groupId } : {}) });
    return { action: 'deny' };
  }

  private openPopup(options: BrowserWindowConstructorOptions, features: string, openerId: number): WebContents {
    // Electron hands over the contents it created for the popup; nothing else from `options`
    // (frame, kiosk, transparency, ...) is used, and the feature string only gives size and position.
    const contents =
      (options as BrowserWindowConstructorOptions & { webContents?: WebContents }).webContents ??
      new WebContentsView({ webPreferences: this.pagePreferences() }).webContents;
    const contentsId = contents.id;
    const popup = new PopupWindow(
      {
        iconPath: this.ctx.iconPath,
        theme: () => this.ctx.theme(),
        anchor: () => (this.win.isDestroyed() ? null : this.win.getBounds()),
        contextMenu: (wc, params, win) => this.pageContextMenu(wc, params, win),
        windowOpen: (next) => this.handleWindowOpen(next, null, contents),
        changed: (p) => {
          if (this.popups.has(p.id)) this.emitTab({ type: 'changed', tabId: p.id });
        },
        closed: (p) => {
          this.openLimiter.forget(contentsId);
          if (this.popups.delete(p.id)) this.emitTab({ type: 'removed', tabId: p.id });
        },
      },
      contents,
      parsePopupFeatures(features),
      openerId,
    );
    this.popups.set(popup.id, popup);
    // Listeners attach a debugger to new pages; let the window finish opening first.
    setImmediate(() => {
      if (this.popups.has(popup.id)) this.emitTab({ type: 'added', tabId: popup.id });
    });
    return contents;
  }

  private createView(tab: Tab): WebContentsView {
    const view = new WebContentsView({ webPreferences: this.pagePreferences() });
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff');
    const wc = view.webContents;
    const contentsId = wc.id;
    wc.setAudioMuted(tab.muted);
    const refresh = (): void => {
      if (wc.isDestroyed()) return;
      tab.url = wc.getURL() || tab.url;
      tab.title = wc.getTitle() || tab.title;
      this.pushState();
      this.emitTab({ type: 'changed', tabId: tab.id });
    };
    wc.on('did-start-loading', () => {
      tab.loading = true;
      this.pushState();
    });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      refresh();
      void this.captureThumbnail(tab);
    });
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        tab.favicon = null;
        // A page must not put an address it has not reached into the address bar.
        if (!details.initiator) tab.url = details.url;
        this.pushState();
      }
    });
    wc.on('did-navigate', (_e, url) => {
      refresh();
      if (!this.isPrivate) this.ctx.data.recordVisit(url, wc.getTitle());
    });
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) {
        refresh();
        if (!this.isPrivate) this.ctx.data.recordVisit(url, wc.getTitle());
      }
    });
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      if (!this.isPrivate) this.ctx.data.updateTitle(tab.url, title);
      this.pushState();
    });
    wc.on('page-favicon-updated', (_e, favicons) => {
      tab.favicon = favicons[0] ?? null;
      this.pushState();
    });
    wc.on('audio-state-changed', (event) => {
      tab.audible = event.audible;
      this.pushState();
    });
    wc.on('found-in-page', (_e, result) => {
      this.send({ type: 'find-result', active: result.activeMatchOrdinal, matches: result.matches });
    });
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        if (this.agentId) {
          tab.loading = false;
          this.pushState();
          return;
        }
        const insecure = this.ctx.network.wasUpgraded(url);
        if (insecure) {
          void wc.loadURL(internalUrl('about', `?insecure=${encodeURIComponent(insecure)}`));
          return;
        }
        tab.loading = false;
        tab.title = description || 'Page failed to load';
        void wc.loadURL(internalUrl('about', `?error=${encodeURIComponent(description)}&url=${encodeURIComponent(url)}`));
      }
    });
    wc.on('render-process-gone', () => {
      tab.loading = false;
      this.pushState();
    });
    wc.on('before-input-event', (event, input) => {
      // Esc always leaves full screen. It is taken here, before the page sees the key.
      if (input.type === 'keyDown' && input.key === 'Escape') {
        // Esc also gives the pointer back; the page still receives the key in that case.
        if (tab.pointerLock) {
          tab.pointerLock = false;
          releasePointerLock(wc);
          if (!tab.htmlFullscreen) this.fullscreenHint.hide();
        }
        if (tab.htmlFullscreen) {
          event.preventDefault();
          exitHtmlFullscreen(wc, this.win);
          return;
        }
      }
      if (this.handleShortcut(input)) event.preventDefault();
    });
    wc.on('focus', () => {
      if (this.overlay) {
        this.setOverlay(false);
        this.send({ type: 'toast', message: '' });
      }
    });
    wc.on('context-menu', (_e, params) => this.pageContextMenu(wc, params));
    wc.on('enter-html-full-screen', () => {
      tab.htmlFullscreen = true;
      this.insets = { left: 0, top: 0, right: 0, bottom: 0 };
      this.layout();
      // Says which site covers the screen and how to leave, in a view the page cannot reach.
      if (tab.id === this.activeId) this.fullscreenHint.show(fullscreenHintText(wc.getURL(), mainFrameOrigin(wc)));
    });
    wc.on('leave-html-full-screen', () => {
      tab.htmlFullscreen = false;
      this.fullscreenHint.hide();
    });
    wc.once('destroyed', () => {
      this.openLimiter.forget(contentsId);
      if (tab.htmlFullscreen || tab.pointerLock) this.fullscreenHint.hide();
      tab.htmlFullscreen = false;
      tab.pointerLock = false;
    });
    // A new document holds no pointer.
    wc.on('did-navigate', () => {
      tab.pointerLock = false;
    });
    guardInternalNavigation(wc);
    wc.on('zoom-changed', (_e, direction) => this.zoom(direction === 'in' ? 0.1 : -0.1));
    wc.setWindowOpenHandler((details) => this.handleWindowOpen(details, tab, wc));
    return view;
  }

  addTab(
    input: string,
    opts: { background?: boolean; pinned?: boolean; groupId?: string | null; after?: string; title?: string; lazy?: boolean } = {},
  ): string {
    let url = input === NEWTAB_URL ? input : resolveInput(input, this.ctx.settings().searchEngine);
    // Agent sessions stay on the web: no browser pages, no local files, nothing but the allowed schemes.
    if (this.agentId && !agentUrlAllowed(url)) url = 'about:blank';
    const tab: Tab = {
      id: randomUUID(),
      view: null,
      url,
      title: opts.title ?? '',
      favicon: null,
      loading: false,
      pinned: opts.pinned ?? false,
      muted: false,
      audible: false,
      groupId: opts.groupId ?? null,
      lastActive: Date.now(),
      thumbnail: null,
      zoom: 1,
      htmlFullscreen: false,
      pointerLock: false,
    };
    const afterIndex = opts.after ? this.tabs.findIndex((t) => t.id === opts.after) : -1;
    if (afterIndex >= 0) this.tabs.splice(afterIndex + 1, 0, tab);
    else this.tabs.push(tab);
    if (!opts.lazy) this.wake(tab);
    if (!opts.background || !this.activeId) this.activate(tab.id);
    else this.pushState();
    this.emitTab({ type: 'added', tabId: tab.id });
    return tab.id;
  }

  private wake(tab: Tab): void {
    if (tab.view) return;
    tab.view = this.createView(tab);
    void tab.view.webContents.loadURL(tab.url).catch(() => undefined);
  }

  activate(id: string): void {
    const popup = this.popups.get(id);
    if (popup) return popup.focus();
    const tab = this.find(id);
    if (!tab) return;
    const previous = this.active();
    if (previous && previous !== tab && previous.view) {
      void this.captureThumbnail(previous);
      this.win.contentView.removeChildView(previous.view);
    }
    this.wake(tab);
    this.activeId = id;
    tab.lastActive = Date.now();
    this.win.contentView.addChildView(tab.view!);
    if (this.overlay) this.win.contentView.addChildView(this.ui);
    // The notice belongs to the page that was on screen; on any page it stays above the page.
    if (previous !== tab) this.fullscreenHint.hide();
    else this.fullscreenHint.raise();
    this.layout();
    if (tab.url === NEWTAB_URL) this.focusAddress();
    else tab.view!.webContents.focus();
    this.pushState();
  }

  closeTab(id: string): void {
    const popup = this.popups.get(id);
    if (popup) return popup.close();
    const index = this.tabs.findIndex((t) => t.id === id);
    if (index < 0) return;
    const [tab] = this.tabs.splice(index, 1);
    if (!tab) return;
    if (!this.isPrivate && tab.url !== NEWTAB_URL) {
      this.closed.unshift({ url: tab.url, title: tab.title, pinned: tab.pinned, groupId: tab.groupId });
      this.closed.length = Math.min(this.closed.length, MAX_CLOSED);
    }
    if (tab.view) {
      this.win.contentView.removeChildView(tab.view);
      tab.view.webContents.close();
    }
    this.emitTab({ type: 'removed', tabId: tab.id });
    if (this.tabs.length === 0) {
      this.win.close();
      return;
    }
    if (this.activeId === id) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)]!;
      this.activeId = null;
      this.activate(next.id);
    } else this.pushState();
  }

  reopenClosed(): void {
    const saved = this.closed.shift();
    if (saved) this.addTab(saved.url, { pinned: saved.pinned, groupId: saved.groupId });
  }

  private suspendIdleTabs(): void {
    if (this.agentId || !this.ctx.pref('suspendTabs', true)) return;
    const now = Date.now();
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.id === this.activeId || !tab.view || tab.pinned || tab.audible) continue;
      if (now - tab.lastActive < SUSPEND_AFTER_MS || isInternalUrl(tab.url)) continue;
      tab.view.webContents.close();
      tab.view = null;
      tab.loading = false;
      changed = true;
    }
    if (changed) this.pushState();
  }

  private async captureThumbnail(tab: Tab): Promise<void> {
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed() || tab.id !== this.activeId) return;
    try {
      const image = await wc.capturePage();
      if (!image.isEmpty()) tab.thumbnail = image.resize({ width: 360 }).toJPEG(70).toString('base64');
    } catch {
      /* the view may have been destroyed while capturing */
    }
  }

  // ----------------------------------------------------------- navigation

  navigate(input: string, id?: string): void {
    const tab = id ? this.find(id) : this.active();
    if (!tab) return;
    const url = resolveInput(input, this.ctx.settings().searchEngine);
    tab.url = url;
    this.wake(tab);
    void tab.view!.webContents.loadURL(url).catch(() => undefined);
    if (this.overlay) this.setOverlay(false);
    tab.view!.webContents.focus();
    this.pushState();
  }

  openInternal(page: InternalPage): void {
    const url = internalUrl(page);
    const existing = this.tabs.find((t) => t.url.startsWith(url));
    if (existing) this.activate(existing.id);
    else this.addTab(url);
  }

  private zoom(delta: number | 'reset'): void {
    const tab = this.active();
    const wc = tab?.view?.webContents;
    if (!tab || !wc) return;
    tab.zoom = delta === 'reset' ? 1 : Math.min(5, Math.max(0.25, Math.round((tab.zoom + delta) * 100) / 100));
    wc.setZoomFactor(tab.zoom);
    this.pushState();
  }

  focusAddress(): void {
    this.ui.webContents.focus();
    this.send({ type: 'focus-address' });
  }

  // -------------------------------------------------------------- command

  async handle(command: UiCommand): Promise<unknown> {
    const wc = this.activeWebContents();
    switch (command.type) {
      case 'ready': {
        this.uiReady = true;
        this.send({ type: 'state', state: this.state() });
        // A vault that was reset or is not protected is said once, in a window of the profile.
        const notice = this.isPrivate ? null : this.ctx.takeVaultNotice();
        if (notice) this.send({ type: 'toast', message: notice });
        return this.state();
      }
      case 'set-content-bounds':
        return this.setContentBounds(command.bounds, command.radius);
      case 'overlay':
        return this.setOverlay(command.on);
      case 'tab-new':
        return this.addTab(command.url ?? NEWTAB_URL, { background: command.background, groupId: command.groupId });
      case 'tab-close':
        return this.closeTab(command.id);
      case 'tab-activate':
        return this.activate(command.id);
      case 'tab-move': {
        const from = this.tabs.findIndex((t) => t.id === command.id);
        if (from < 0) return;
        const [tab] = this.tabs.splice(from, 1);
        this.tabs.splice(Math.max(0, Math.min(command.index, this.tabs.length)), 0, tab!);
        return this.pushState();
      }
      case 'tab-pin': {
        const tab = this.find(command.id);
        if (!tab) return;
        tab.pinned = command.pinned;
        this.tabs = [...this.tabs.filter((t) => t.pinned), ...this.tabs.filter((t) => !t.pinned)];
        return this.pushState();
      }
      case 'tab-mute': {
        const tab = this.find(command.id);
        if (!tab) return;
        tab.muted = command.muted;
        tab.view?.webContents.setAudioMuted(command.muted);
        return this.pushState();
      }
      case 'tab-duplicate': {
        const tab = this.find(command.id);
        return tab ? this.addTab(tab.url, { after: tab.id, groupId: tab.groupId }) : undefined;
      }
      case 'tab-reopen':
        return this.reopenClosed();
      case 'tab-close-others':
        for (const tab of [...this.tabs]) if (tab.id !== command.id && !tab.pinned) this.closeTab(tab.id);
        return;
      case 'tab-group': {
        const tab = this.find(command.id);
        if (tab) tab.groupId = command.groupId;
        return this.pushState();
      }
      case 'group-create': {
        const group: TabGroup = { id: randomUUID(), name: command.name, color: command.color, collapsed: false };
        this.groups.push(group);
        for (const tab of this.tabs) if (command.tabIds.includes(tab.id)) tab.groupId = group.id;
        this.pushState();
        return group.id;
      }
      case 'group-update': {
        const group = this.groups.find((g) => g.id === command.id);
        if (!group) return;
        if (command.name !== undefined) group.name = command.name;
        if (command.color !== undefined) group.color = command.color;
        if (command.collapsed !== undefined) group.collapsed = command.collapsed;
        return this.pushState();
      }
      case 'group-remove':
        this.groups = this.groups.filter((g) => g.id !== command.id);
        for (const tab of this.tabs) if (tab.groupId === command.id) tab.groupId = null;
        return this.pushState();
      case 'navigate':
        return this.navigate(command.input, command.id);
      case 'back':
        return wc?.navigationHistory.goBack();
      case 'forward':
        return wc?.navigationHistory.goForward();
      case 'reload':
        return command.hard ? wc?.reloadIgnoringCache() : wc?.reload();
      case 'stop':
        return wc?.stop();
      case 'find':
        if (command.text) wc?.findInPage(command.text, { forward: command.forward ?? true, findNext: command.next ?? false });
        else wc?.stopFindInPage('clearSelection');
        return;
      case 'find-stop':
        wc?.stopFindInPage('clearSelection');
        wc?.focus();
        return;
      case 'zoom':
        return this.zoom(command.delta);
      case 'window':
        if (command.action === 'minimize') this.win.minimize();
        else if (command.action === 'maximize') {
          if (this.win.isMaximized()) this.win.unmaximize();
          else this.win.maximize();
        }
        else if (command.action === 'fullscreen') this.win.setFullScreen(!this.win.isFullScreen());
        else this.win.close();
        return;
      case 'window-new':
        this.ctx.openWindow({ isPrivate: command.private ?? false });
        return undefined;
      case 'settings-set':
        return this.ctx.updateSettings(command.patch);
      case 'suggest':
        return this.ctx.data.suggest(command.text, this.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })));
      case 'bookmark-toggle': {
        const tab = this.active();
        if (tab && !isInternalUrl(tab.url)) this.ctx.data.toggleBookmark(tab.url, tab.title);
        return this.pushState();
      }
      case 'devtools':
        return wc?.toggleDevTools();
      case 'print':
        return wc?.print({ printBackground: true });
      case 'tab-context-menu':
        return this.tabContextMenu(command.id);
      case 'app-menu':
        return this.appMenu(command.x, command.y);
      case 'thumbnails': {
        await this.captureThumbnail(this.active()!);
        return Object.fromEntries(this.tabs.map((t) => [t.id, t.thumbnail ? `data:image/jpeg;base64,${t.thumbnail}` : null]));
      }
      case 'open-internal':
        return this.openInternal(command.page);
      case 'sidebar-data':
        return this.sidebarData(command.panel);
      case 'favorites':
        return this.sidebarData('bookmarks')[0]?.children?.filter((item) => item.url) ?? [];
      case 'reading-add': {
        const tab = this.active();
        if (tab && /^https?:/.test(tab.url)) this.ctx.profileData.store.bookmarks.addToReadingList({ url: tab.url, title: tab.title });
        this.ctx.broadcastPages({ type: 'data-changed' });
        return this.send({ type: 'toast', message: 'Added to Reading List' });
      }
      case 'reading-toggle':
        this.ctx.profileData.store.bookmarks.setRead(command.id, command.read);
        return this.ctx.broadcastPages({ type: 'data-changed' });
      case 'reader':
        return wc?.executeJavaScript(READER_SCRIPT, true).catch(() => undefined);
      case 'pip':
        return wc?.executeJavaScript(PIP_SCRIPT, true).catch(() => undefined);
      case 'share':
        return this.shareMenu(command.x, command.y);
      case 'agent-focus':
        return this.ctx.focusAgentSession(String(command.id), this);
    }
  }

  private sidebarData(panel: SidebarPanel): SidebarItem[] {
    if (panel === 'agent') {
      return (this.ctx.platform?.live() ?? []).map((s) => ({
        id: s.id,
        title: s.title || s.url || 'New session',
        url: s.url,
        detail: s.phase === 'ready' ? (s.driver === 'electron-tab' ? 'Visible window' : 'Isolated browser') : 'Starting',
      }));
    }
    const { store } = this.ctx.profileData;
    const tree = (parentId: string): SidebarItem[] =>
      store.bookmarks.children(parentId).map((node) => ({
        id: node.id,
        title: node.title || node.url || '',
        ...(node.url ? { url: node.url } : { children: tree(node.id) }),
      }));
    if (panel === 'bookmarks') {
      return [
        { id: 'bar', title: 'Favorites', children: tree('bar') },
        { id: 'other', title: 'Other Bookmarks', children: tree('other') },
      ];
    }
    if (panel === 'reading-list') {
      return store.bookmarks.readingList().map((node) => ({ id: node.id, title: node.title || node.url || '', url: node.url ?? '', read: node.read }));
    }
    if (panel === 'history') {
      const seen = new Set<string>();
      return store.history
        .recent(150)
        .filter((visit) => !seen.has(visit.url) && seen.add(visit.url))
        .slice(0, 80)
        .map((visit) => ({
          id: String(visit.id),
          title: visit.title || visit.url,
          url: visit.url,
          detail: new Date(visit.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
        }));
    }
    return [];
  }

  private shareMenu(x: number, y: number): void {
    const tab = this.active();
    const wc = tab?.view?.webContents;
    if (!tab || !wc) return;
    const shareable = /^https?:/.test(tab.url);
    Menu.buildFromTemplate([
      { label: 'Copy Link', enabled: shareable, click: () => clipboard.writeText(tab.url) },
      {
        label: 'Email Link',
        enabled: shareable,
        click: () => void shell.openExternal(`mailto:?subject=${encodeURIComponent(tab.title)}&body=${encodeURIComponent(tab.url)}`),
      },
      { label: 'Add to Reading List', enabled: shareable, click: () => void this.handle({ type: 'reading-add' }) },
      { type: 'separator' },
      { label: 'Show Reader', enabled: shareable, click: () => void this.handle({ type: 'reader' }) },
      { label: 'Picture in Picture', enabled: shareable, click: () => void this.handle({ type: 'pip' }) },
      { type: 'separator' },
      {
        label: 'Save as PDF…',
        click: () => {
          void (async () => {
            const picked = await dialog.showSaveDialog(this.win, { defaultPath: `.pdf` });
            if (picked.filePath) writeFileSync(picked.filePath, await wc.printToPDF({ printBackground: true }));
          })();
        },
      },
      { label: 'Open in Default System Browser', enabled: shareable, click: () => void shell.openExternal(tab.url) },
    ]).popup({ window: this.win, x: Math.round(x), y: Math.round(y) });
  }

  // ------------------------------------------------------------ shortcuts

  private handleShortcut(input: Input): boolean {
    if (input.type !== 'keyDown') return false;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    const key = input.key.toLowerCase();
    // The window of an agent session only has the shortcuts that act on its own tabs.
    if (this.agentId !== null && !agentShortcutAllowed({ key, mod, shift: input.shift, alt: input.alt })) return false;
    const wc = this.activeWebContents();
    const run = (fn: () => unknown): boolean => {
      fn();
      return true;
    };
    if (key === 'f5') return run(() => (mod ? wc?.reloadIgnoringCache() : wc?.reload()));
    if (key === 'f12') return run(() => wc?.toggleDevTools());
    if (key === 'f11') return run(() => this.win.setFullScreen(!this.win.isFullScreen()));
    if (key === 'f6') return run(() => this.focusAddress());
    if (key === 'escape' && this.win.isFullScreen() && !input.alt) return run(() => this.win.setFullScreen(false));
    if (input.alt && !mod) {
      if (key === 'arrowleft') return run(() => wc?.navigationHistory.goBack());
      if (key === 'arrowright') return run(() => wc?.navigationHistory.goForward());
      if (key === 'd') return run(() => this.focusAddress());
      return false;
    }
    if (!mod) return false;
    if (input.shift) {
      switch (key) {
        case 't':
          return run(() => this.reopenClosed());
        case 'n':
          return run(() => this.ctx.openWindow({ isPrivate: true }));
        case 'tab':
          return run(() => this.cycle(-1));
        case 'r':
          return run(() => wc?.reloadIgnoringCache());
        case 'i':
          return run(() => wc?.toggleDevTools());
        case 'l':
        case 's':
          return run(() => this.send({ type: 'toggle-sidebar' }));
        case 'b':
          return run(() => this.ctx.updateSettings({ showBookmarksBar: !this.ctx.settings().showBookmarksBar }));
        case 'o':
          return run(() => this.openInternal('bookmarks'));
        case '\\':
        case '|':
          return run(() => this.send({ type: 'show-overview' }));
        case 'delete':
          return run(() => this.openInternal('history'));
        case 'd':
          return run(() => this.handle({ type: 'reading-add' }));
        case 'p':
          return run(() => this.handle({ type: 'pip' }));
        default:
          return false;
      }
    }
    switch (key) {
      case 't':
        return run(() => this.addTab(NEWTAB_URL));
      case 'n':
        return run(() => this.ctx.openWindow({}));
      case 'w':
      case 'f4':
        return run(() => this.activeId && this.closeTab(this.activeId));
      case 'l':
      case 'k':
      case 'e':
        return run(() => this.focusAddress());
      case 'r':
        return run(() => wc?.reload());
      case 'f':
        return run(() => {
          this.ui.webContents.focus();
          this.send({ type: 'find-open' });
        });
      case 'd':
        return run(() => this.handle({ type: 'bookmark-toggle' }));
      case 'h':
      case 'y':
        return run(() => this.openInternal('history'));
      case 'j':
        return run(() => this.openInternal('downloads'));
      case ',':
        return run(() => this.openInternal('settings'));
      case 'p':
        return run(() => wc?.print({ printBackground: true }));
      case 'tab':
        return run(() => this.cycle(1));
      case 'pagedown':
        return run(() => this.cycle(1));
      case 'pageup':
        return run(() => this.cycle(-1));
      case '=':
      case '+':
        return run(() => this.zoom(0.1));
      case '-':
        return run(() => this.zoom(-0.1));
      case '0':
        return run(() => this.zoom('reset'));
      case '[':
        return run(() => wc?.navigationHistory.goBack());
      case ']':
        return run(() => wc?.navigationHistory.goForward());
      default:
        if (/^[1-9]$/.test(key)) {
          const index = key === '9' ? this.tabs.length - 1 : Number(key) - 1;
          const tab = this.tabs[index];
          return tab ? run(() => this.activate(tab.id)) : false;
        }
        return false;
    }
  }

  private cycle(direction: 1 | -1): void {
    const index = this.tabs.findIndex((t) => t.id === this.activeId);
    const next = this.tabs[(index + direction + this.tabs.length) % this.tabs.length];
    if (next) this.activate(next.id);
  }

  // ---------------------------------------------------------------- menus

  private pageContextMenu(wc: WebContents, params: Electron.ContextMenuParams, win: BaseWindow = this.win): void {
    const items: MenuItemConstructorOptions[] = [];
    // Addresses in the menu come from the page: they open under the same rules as `window.open`.
    const fromInternal = isInternalAddress(wc.isDestroyed() ? '' : wc.getURL());
    const mayOpen = (url: string): boolean => (this.agentId ? agentUrlAllowed(url) : pageOpenUrlAllowed(url) || (fromInternal && isInternalAddress(url)));
    if (params.linkURL) {
      const openable = mayOpen(params.linkURL);
      items.push({ label: 'Open Link in New Tab', enabled: openable, click: () => this.addTab(params.linkURL, { background: true }) });
      // An agent session has one window; a link of a private window stays in its private session.
      const storage = newWindowStorage({ agent: this.agentId !== null, isPrivate: this.isPrivate });
      if (storage === 'same-private-session') {
        items.push({
          label: 'Open Link in New Private Window',
          enabled: openable,
          click: () => this.ctx.openWindow({ urls: [params.linkURL], isPrivate: true, privateSession: this.session }),
        });
      } else if (storage === 'profile') {
        items.push(
          { label: 'Open Link in New Window', enabled: openable, click: () => this.ctx.openWindow({ urls: [params.linkURL] }) },
          { label: 'Open Link in Private Window', enabled: openable, click: () => this.ctx.openWindow({ urls: [params.linkURL], isPrivate: true }) },
        );
      }
      items.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) }, { type: 'separator' });
    }
    if (params.mediaType === 'image') {
      items.push(
        { label: 'Open Image in New Tab', enabled: mayOpen(params.srcURL) || PLAIN_IMAGE_DATA.test(params.srcURL), click: () => this.addTab(params.srcURL, { background: true }) },
        { label: 'Save Image As…', click: () => wc.downloadURL(params.srcURL) },
        { label: 'Copy Image', click: () => wc.copyImageAt(params.x, params.y) },
        { type: 'separator' },
      );
    }
    if (params.isEditable) {
      items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    } else if (params.selectionText) {
      const text = params.selectionText.trim();
      items.push(
        { role: 'copy' },
        { label: `Search for “${text.slice(0, 32)}”`, click: () => this.addTab(text) },
      );
    } else if (!params.linkURL && params.mediaType === 'none') {
      items.push(
        { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
        { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
        { label: 'Reload', click: () => wc.reload() },
        { type: 'separator' },
        { label: 'Save Page As…', click: () => wc.downloadURL(wc.getURL()) },
        { label: 'Print…', click: () => wc.print({ printBackground: true }) },
        { label: 'View Page Source', click: () => this.addTab(`view-source:${wc.getURL()}`) },
      );
    }
    items.push({ type: 'separator' }, { label: 'Inspect', click: () => wc.inspectElement(params.x, params.y) });
    Menu.buildFromTemplate(items).popup({ window: win });
  }

  private tabContextMenu(id: string): void {
    const tab = this.find(id);
    if (!tab) return;
    const groupItems: MenuItemConstructorOptions[] = this.groups.map((g) => ({
      label: g.name,
      type: 'radio',
      checked: tab.groupId === g.id,
      click: () => this.handle({ type: 'tab-group', id, groupId: g.id }),
    }));
    Menu.buildFromTemplate([
      { label: 'New Tab', click: () => this.addTab(NEWTAB_URL, { after: id }) },
      { label: 'Duplicate', click: () => this.handle({ type: 'tab-duplicate', id }) },
      { label: tab.pinned ? 'Unpin Tab' : 'Pin Tab', click: () => this.handle({ type: 'tab-pin', id, pinned: !tab.pinned }) },
      { label: tab.muted ? 'Unmute Tab' : 'Mute Tab', click: () => this.handle({ type: 'tab-mute', id, muted: !tab.muted }) },
      { type: 'separator' },
      {
        label: 'Move to Tab Group',
        submenu: [
          {
            label: 'New Tab Group',
            click: () => this.handle({ type: 'group-create', name: tab.title.slice(0, 24) || 'Group', color: this.ctx.settings().accent, tabIds: [id] }),
          },
          ...(tab.groupId ? [{ label: 'Remove from Group', click: () => this.handle({ type: 'tab-group', id, groupId: null }) }] : []),
          ...(groupItems.length ? [{ type: 'separator' as const }, ...groupItems] : []),
        ],
      },
      {
        label: 'Move to New Window',
        // The tab keeps its storage: a private tab stays in its private session, and a tab of an agent session stays in its window.
        enabled: this.tabs.length > 1 && newWindowStorage({ agent: this.agentId !== null, isPrivate: this.isPrivate }) !== 'none',
        click: () => {
          const url = tab.url;
          const storage = newWindowStorage({ agent: this.agentId !== null, isPrivate: this.isPrivate });
          if (storage === 'none') return;
          this.closeTab(id);
          this.ctx.openWindow(storage === 'same-private-session' ? { urls: [url], isPrivate: true, privateSession: this.session } : { urls: [url] });
        },
      },
      { type: 'separator' },
      { label: 'Close Tab', click: () => this.closeTab(id) },
      { label: 'Close Other Tabs', enabled: this.tabs.length > 1, click: () => this.handle({ type: 'tab-close-others', id }) },
      { label: 'Reopen Closed Tab', enabled: this.closed.length > 0, click: () => this.reopenClosed() },
    ]).popup({ window: this.win });
  }

  private appMenu(x: number, y: number): void {
    const wc = this.activeWebContents();
    const settings = this.ctx.settings();
    Menu.buildFromTemplate([
      { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => this.addTab(NEWTAB_URL) },
      { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => this.ctx.openWindow({}) },
      { label: 'New Private Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => this.ctx.openWindow({ isPrivate: true }) },
      { type: 'separator' },
      { label: 'History', accelerator: 'CmdOrCtrl+H', click: () => this.openInternal('history') },
      { label: 'Bookmarks', accelerator: 'CmdOrCtrl+Shift+O', click: () => this.openInternal('bookmarks') },
      { label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: () => this.openInternal('downloads') },
      { label: 'Passwords', click: () => this.openInternal('passwords') },
      { label: 'Extensions', click: () => this.openInternal('extensions') },
      { type: 'separator' },
      { label: 'Agent Dashboard', click: () => this.openInternal('dashboard') },
      { type: 'separator' },
      {
        label: 'Zoom',
        submenu: [
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => this.zoom(0.1) },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => this.zoom(-0.1) },
          { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => this.zoom('reset') },
        ],
      },
      { label: 'Find in Page…', accelerator: 'CmdOrCtrl+F', click: () => { this.ui.webContents.focus(); this.send({ type: 'find-open' }); } },
      { label: 'Print…', accelerator: 'CmdOrCtrl+P', click: () => wc?.print({ printBackground: true }) },
      { label: 'Show Bookmarks Bar', type: 'checkbox', checked: settings.showBookmarksBar, click: () => this.ctx.updateSettings({ showBookmarksBar: !settings.showBookmarksBar }) },
      { label: 'Developer Tools', accelerator: 'F12', click: () => wc?.toggleDevTools() },
      { type: 'separator' },
      { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => this.openInternal('settings') },
      { label: 'Diagnostics', click: () => this.openInternal('diagnostics') },
      { label: 'About Bonnie', click: () => this.openInternal('about') },
      { type: 'separator' },
      { label: 'Quit', click: () => this.ctx.quit() },
    ]).popup({ window: this.win, x: Math.round(x), y: Math.round(y) });
  }

  openExternal(url: string): void {
    let protocol = '';
    try {
      protocol = new URL(url).protocol;
    } catch {
      return;
    }
    // Only addresses the system hands to a browser or a mail program.
    if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'mailto:') return;
    void shell.openExternal(url);
  }
}
