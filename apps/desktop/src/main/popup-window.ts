import {
  BaseWindow,
  WebContentsView,
  app,
  nativeTheme,
  screen,
  type ContextMenuParams,
  type HandlerDetails,
  type Rectangle,
  type WebContents,
  type WindowOpenHandlerResponse,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hostOs } from './os';
import { getLocale } from '../shared/i18n';
import {
  POPUP_BAR_HEIGHT,
  POPUP_DEFAULT_HEIGHT,
  POPUP_DEFAULT_WIDTH,
  POPUP_MIN_HEIGHT,
  POPUP_MIN_WIDTH,
  clampPopupBounds,
  formatOrigin,
  popupDisplay,
  popupWindowTitle,
  type PopupBarState,
  type PopupPlacement,
} from '../shared/popup';
import type { ThemeMode } from '../shared/types';
import { exitHtmlFullscreen } from './fullscreen-hint';
import { guardInternalNavigation, mainFrameOrigin } from './page-guards';

/** What a popup window needs from the browser window it belongs to. */
export interface PopupHost {
  readonly iconPath: string;
  theme(): ThemeMode;
  /** Bounds of the owning window; a popup without a position opens over it. */
  anchor(): Rectangle | null;
  contextMenu(contents: WebContents, params: ContextMenuParams, win: BaseWindow): void;
  /** `window.open` from inside the popup follows the same rules as from a tab. */
  windowOpen(details: HandlerDetails): WindowOpenHandlerResponse;
  changed(popup: PopupWindow): void;
  closed(popup: PopupWindow): void;
}

/**
 * A window opened by a page with `window.open`. The page does not get a bare window: the top
 * of it is an address strip drawn by the browser in a view of its own, so the person always
 * sees which site the popup belongs to. The page lives in a second view below the strip and
 * can neither draw over it, nor size or move the window so that the strip disappears.
 */
export class PopupWindow {
  readonly id = randomUUID();
  readonly win: BaseWindow;
  readonly bar: WebContentsView;
  private readonly page: WebContentsView;
  private loading = false;
  /** Set while the page shows an error instead of the address it was sent to. */
  private failure: { url: string; code: number } | null = null;
  private clearFailureOnCommit = false;
  private barReady = false;
  private htmlFullscreen = false;
  private readonly onTheme = (): void => this.push();

  constructor(
    private readonly host: PopupHost,
    readonly contents: WebContents,
    placement: PopupPlacement,
    /** Id of the page that opened this window; openers have a limit on the windows they keep open. */
    readonly openerId: number | null = null,
  ) {
    const dark = nativeTheme.shouldUseDarkColors;
    // Only size and position are taken from the page; frame, title bar and the like are ours.
    this.win = new BaseWindow({
      width: POPUP_DEFAULT_WIDTH,
      height: POPUP_DEFAULT_HEIGHT,
      minWidth: POPUP_MIN_WIDTH,
      minHeight: POPUP_MIN_HEIGHT,
      title: 'Bonnie',
      show: false,
      frame: true,
      transparent: false,
      kiosk: false,
      fullscreen: false,
      alwaysOnTop: false,
      backgroundColor: dark ? '#1c1c1e' : '#f2f2f4',
      icon: host.iconPath,
    });
    this.win.removeMenu();

    this.page = new WebContentsView({ webContents: contents });
    this.page.setBackgroundColor(dark ? '#1c1c1e' : '#ffffff');
    this.bar = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, '../preload/popup-bar.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: false,
      },
    });
    this.bar.setBackgroundColor(dark ? '#1c1c1e' : '#f2f2f4');
    this.win.contentView.addChildView(this.page);
    this.win.contentView.addChildView(this.bar);
    this.layout();
    this.loadBar();
    this.wireBar();
    this.wirePage();

    this.win.on('resize', () => this.layout());
    for (const name of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const) {
      this.win.on(name as 'maximize', () => this.layout());
    }
    this.win.on('closed', () => {
      nativeTheme.removeListener('updated', this.onTheme);
      if (!this.contents.isDestroyed()) this.contents.close();
      if (!this.bar.webContents.isDestroyed()) this.bar.webContents.close();
      this.host.closed(this);
    });
    nativeTheme.on('updated', this.onTheme);

    const frame = this.frameSize();
    const anchor = host.anchor();
    const width = (placement.width ?? POPUP_DEFAULT_WIDTH) + frame.width;
    const height = (placement.height ?? POPUP_DEFAULT_HEIGHT) + POPUP_BAR_HEIGHT + frame.height;
    this.place({
      x: placement.left ?? (anchor ? anchor.x + (anchor.width - Math.max(width, POPUP_MIN_WIDTH)) / 2 : undefined),
      y: placement.top ?? (anchor ? anchor.y + (anchor.height - Math.max(height, POPUP_MIN_HEIGHT)) / 2 : undefined),
      width,
      height,
    });
    this.push();
    this.win.show();
    this.contents.focus();
  }

  url(): string {
    return this.contents.isDestroyed() ? '' : this.contents.getURL() || 'about:blank';
  }

  title(): string {
    return this.contents.isDestroyed() ? '' : this.contents.getTitle();
  }

  focus(): void {
    if (this.win.isDestroyed()) return;
    if (this.win.isMinimized()) this.win.restore();
    this.win.focus();
  }

  close(): void {
    if (!this.win.isDestroyed()) this.win.destroy();
  }

  /** What the strip shows right now. Always derived from the document that is actually displayed. */
  state(): PopupBarState {
    const url = this.failure?.url ?? this.url();
    // A blank document is written by the page that opened it: the strip names that origin,
    // read from the document itself, and never presents it as a page of the browser.
    return {
      ...popupDisplay(url, mainFrameOrigin(this.contents), this.failure?.code ?? null),
      loading: this.loading,
      theme: this.host.theme(),
      locale: getLocale(),
    };
  }

  // --------------------------------------------------------------- layout

  private frameSize(): { width: number; height: number } {
    const outer = this.win.getBounds();
    const inner = this.win.getContentBounds();
    return { width: Math.max(0, outer.width - inner.width), height: Math.max(0, outer.height - inner.height) };
  }

  /** The strip keeps its place in every window state, HTML full screen included. */
  private layout(): void {
    if (this.win.isDestroyed()) return;
    const { width, height } = this.win.getContentBounds();
    this.bar.setBounds({ x: 0, y: 0, width, height: POPUP_BAR_HEIGHT });
    this.page.setBounds({ x: 0, y: POPUP_BAR_HEIGHT, width, height: Math.max(0, height - POPUP_BAR_HEIGHT) });
  }

  /** Moves and sizes the window, kept at a readable size and inside the work area of a display. */
  private place(wanted: { x?: number; y?: number; width: number; height: number }): void {
    const current = this.win.getBounds();
    const int = (value: number, fallback: number): number => (Number.isFinite(value) ? Math.round(value) : fallback);
    const probe = {
      x: int(wanted.x ?? current.x, current.x),
      y: int(wanted.y ?? current.y, current.y),
      width: Math.max(1, int(wanted.width, current.width)),
      height: Math.max(1, int(wanted.height, current.height)),
    };
    const display = screen.getDisplayMatching(probe);
    this.win.setBounds(clampPopupBounds(wanted, display.workArea));
  }

  // ------------------------------------------------------------------ bar

  private loadBar(): void {
    const devServer = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'];
    if (devServer) void this.bar.webContents.loadURL(`${devServer}/popup.html`).catch(() => undefined);
    else void this.bar.webContents.loadFile(join(__dirname, '../renderer/popup.html')).catch(() => undefined);
  }

  private wireBar(): void {
    const wc = this.bar.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event) => event.preventDefault());
    wc.on('did-finish-load', () => {
      this.barReady = true;
      this.push();
    });
    wc.on('render-process-gone', () => {
      this.barReady = false;
      if (!this.win.isDestroyed() && !wc.isDestroyed()) this.loadBar();
    });
  }

  private push(): void {
    if (this.win.isDestroyed() || this.contents.isDestroyed()) return;
    const state = this.state();
    // The origin leads the title of the window, so a title chosen by the page never stands alone.
    this.win.setTitle(popupWindowTitle(formatOrigin(state), this.title()));
    if (this.barReady && !this.bar.webContents.isDestroyed()) this.bar.webContents.send('bonnie:popup-bar', state);
  }

  // ----------------------------------------------------------------- page

  private wirePage(): void {
    const wc = this.contents;
    const changed = (): void => {
      this.push();
      this.host.changed(this);
    };
    wc.on('did-start-loading', () => {
      this.loading = true;
      this.push();
    });
    wc.on('did-stop-loading', () => {
      this.loading = false;
      changed();
    });
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      // The strip keeps showing the document on screen; the next commit replaces it.
      this.clearFailureOnCommit = true;
      this.push();
    });
    wc.on('did-navigate', () => {
      if (this.clearFailureOnCommit) this.failure = null;
      this.clearFailureOnCommit = false;
      changed();
    });
    wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame) changed();
    });
    wc.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      this.failure = { url, code };
      this.clearFailureOnCommit = false;
      changed();
    });
    wc.on('page-title-updated', () => changed());
    wc.on('render-process-gone', () => {
      this.loading = false;
      this.push();
    });
    // The strip stays on screen in full screen, so the origin of the page is always in view.
    wc.on('enter-html-full-screen', () => {
      this.htmlFullscreen = true;
      this.layout();
    });
    wc.on('leave-html-full-screen', () => {
      this.htmlFullscreen = false;
      this.layout();
    });
    guardInternalNavigation(wc);
    // window.moveTo, window.resizeTo and friends: honoured, but never past the limits.
    wc.on('content-bounds-updated', (event, bounds) => {
      event.preventDefault();
      if (this.win.isDestroyed() || this.win.isFullScreen() || this.win.isMaximized() || this.win.isMinimized()) return;
      this.place(bounds);
    });
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const mod = hostOs.shortcutModifier.isPrimaryDown(input);
      const key = input.key.toLowerCase();
      if (key === 'escape' && (this.htmlFullscreen || (this.win.isFullScreen() && !input.alt))) {
        // Esc always leaves full screen; the page never sees the key.
        event.preventDefault();
        exitHtmlFullscreen(wc, this.win);
      } else if (mod && !input.shift && !input.alt && (key === 'w' || key === 'f4')) {
        event.preventDefault();
        this.win.close();
      } else if (key === 'f5' || (mod && !input.alt && key === 'r')) {
        event.preventDefault();
        if (mod && (key === 'f5' || input.shift)) wc.reloadIgnoringCache();
        else wc.reload();
      }
    });
    wc.on('context-menu', (_event, params) => this.host.contextMenu(wc, params, this.win));
    wc.setWindowOpenHandler((details) => this.host.windowOpen(details));
    // window.close() from the page, or the page going away for any other reason, takes the window along.
    wc.once('destroyed', () => this.close());
  }
}
