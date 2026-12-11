import { WebContentsView, nativeTheme, type BaseWindow, type WebContents } from 'electron';
import { FULLSCREEN_HINT_MS, FULLSCREEN_HINT_SIZE, fullscreenHintUrl } from '../shared/fullscreen-hint';

/** World the pointer release runs in. */
const POINTER_WORLD_ID = 4218;

/** Gives the mouse pointer back from a page that holds it, from outside the world of the page. */
export function releasePointerLock(contents: WebContents): void {
  if (contents.isDestroyed()) return;
  void contents.executeJavaScriptInIsolatedWorld(POINTER_WORLD_ID, [{ code: 'document.pointerLockElement ? (document.exitPointerLock(), true) : false' }]).catch(() => undefined);
}

/** World the exit request runs in: scripts of the page cannot see or replace anything there. */
const EXIT_WORLD_ID = 4217;
const HINT_TOP = 28;

/**
 * Leaves HTML full screen from the main process. The request runs outside the world of the
 * page, so the page can neither see the key that caused it nor stand in the way.
 */
export function exitHtmlFullscreen(contents: WebContents, win: BaseWindow): void {
  if (!contents.isDestroyed()) {
    void contents
      .executeJavaScriptInIsolatedWorld(EXIT_WORLD_ID, [{ code: 'document.fullscreenElement ? document.exitFullscreen().then(() => true, () => false) : false' }])
      .catch(() => undefined);
  }
  if (!win.isDestroyed() && win.isFullScreen()) win.setFullScreen(false);
}

/**
 * The notice a window shows for a few seconds when one of its pages enters full screen. It is
 * a view of the browser placed above the page: the page cannot draw over it, read it or
 * remove it, and its text is built here from the parsed address of the page.
 */
export class FullscreenHint {
  private view: WebContentsView | null = null;
  private timer: NodeJS.Timeout | null = null;
  private current: string | null = null;
  /** True once the view of the notice is part of the window. */
  private attached = false;

  constructor(
    private readonly win: BaseWindow,
    private readonly host: {
      /** Gives the keyboard back to the page in full screen. */
      returnFocus(): void;
      /** Leaves full screen. */
      escape(): void;
    },
  ) {}

  /** The text on display, or null. */
  text(): string | null {
    return this.current;
  }

  /** Shows a notice; `text` is built by the browser from the parsed address of the page. */
  show(text: string): void {
    if (this.win.isDestroyed()) return;
    this.hide();
    const view = new WebContentsView({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false, transparent: true },
    });
    view.setBackgroundColor('#00000000');
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event) => event.preventDefault());
    // The notice never keeps the keyboard: focus goes straight back to the page, and an Esc
    // that lands here in the meantime still leaves full screen.
    wc.on('focus', () => setImmediate(() => this.host.returnFocus()));
    wc.on('before-input-event', (event, input) => {
      event.preventDefault();
      if (input.type === 'keyDown' && input.key === 'Escape') this.host.escape();
    });
    this.view = view;
    this.current = text;
    // The view joins the window only once its document is there. A view that loads while it
    // is part of the window takes the keyboard, which would also end a pointer lock of the page.
    wc.once('did-finish-load', () => {
      if (this.view !== view || this.win.isDestroyed()) return;
      this.attached = true;
      this.win.contentView.addChildView(view);
      this.layout();
    });
    void wc.loadURL(fullscreenHintUrl(text, nativeTheme.shouldUseDarkColors)).catch(() => undefined);
    this.timer = setTimeout(() => this.hide(), FULLSCREEN_HINT_MS);
  }

  /** Keeps the notice centred near the top edge, above every other view. */
  layout(): void {
    if (!this.view || !this.attached || this.win.isDestroyed()) return;
    const { width } = this.win.getContentBounds();
    const hintWidth = Math.min(FULLSCREEN_HINT_SIZE.width, Math.max(0, width - 24));
    this.view.setBounds({ x: Math.round((width - hintWidth) / 2), y: HINT_TOP, width: hintWidth, height: FULLSCREEN_HINT_SIZE.height });
  }

  /** Puts the notice back on top after other views were re-ordered. */
  raise(): void {
    if (this.view && this.attached && !this.win.isDestroyed()) this.win.contentView.addChildView(this.view);
  }

  hide(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.current = null;
    const view = this.view;
    const attached = this.attached;
    this.view = null;
    this.attached = false;
    if (!view) return;
    if (attached && !this.win.isDestroyed()) this.win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }
}
