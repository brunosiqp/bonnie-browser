import { app, ipcMain, nativeTheme, session, type Session, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentProfile } from './services/profiles';
import { t } from '../shared/i18n';
import type { PlatformInfo } from '../shared/page-api';
import { defaultUiSettings, type Suggestion, type ThemeMode, type UiCommand, type UiSettings } from '../shared/types';
import { ProfileData } from './data';
import { registerInternalProtocol } from './internal';
import { hostOs } from './os';
import { registerPageBridge } from './pages';
import { registerAutofill } from './services/autofill';
import { registerAsBrowser } from './services/default-browser';
import { vaultNotice, vaultStatusMessage, type VaultStatus } from '../shared/vault-notice';
import { DownloadManager, type DownloadPolicy } from './services/downloads';
import { ExtensionManager } from './services/extensions';
import { NetworkGuard } from './services/network';
import { attachPermissions } from './services/permissions';
import { onTestProfile } from './profile-location';
import { Updater } from './services/updater';
import { BrowserWindowController, type SavedWindow, type WindowOptions } from './window';

/** Data operations the window controller needs. Backed by the profile database. */
export interface DataLayer {
  isBookmarked(url: string): boolean;
  toggleBookmark(url: string, title: string): void;
  recordVisit(url: string, title: string): void;
  updateTitle(url: string, title: string): void;
  suggest(text: string, tabs: { id: string; title: string; url: string }[]): Suggestion[];
}

/** Hooks the agent platform registers once it has started. */
export interface PlatformHooks {
  info(): PlatformInfo;
  sessions(): number;
  /** Sessions that are starting or running, newest first. */
  live(): { id: string; title: string; url: string; driver: string; phase: string }[];
  request(method: string, path: string, body: unknown): Promise<unknown>;
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

const LOG_ROTATE_BYTES = 2 * 1024 * 1024;

export class AppContext {
  readonly windows = new Set<BrowserWindowController>();
  readonly translucent: boolean;
  readonly iconPath: string;
  readonly userData: string;
  readonly logDir: string;
  readonly network: NetworkGuard;
  readonly downloads: DownloadManager;
  readonly updater: Updater;
  readonly extensions: ExtensionManager;
  platform: PlatformHooks | null = null;
  private uiSettings: UiSettings;
  private prefs: Record<string, unknown>;
  private readonly prepared = new WeakSet<Session>();
  private readonly recentLog: string[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private quitting = false;
  private lastSession: SavedWindow[] = [];
  private vaultNoticeTaken = false;

  static async create(): Promise<AppContext> {
    const userData = app.getPath('userData');
    mkdirSync(userData, { recursive: true });
    const uiSettings = { ...defaultUiSettings, ...readJson<Partial<UiSettings>>(join(userData, 'ui-settings.json'), {}) };
    const holder: { ctx?: AppContext } = {};
    const early: string[] = [];
    const profileData = await ProfileData.open(
      join(userData, 'profiles', 'default'),
      () => holder.ctx?.settings().searchEngine ?? uiSettings.searchEngine,
      (message) => (holder.ctx ? holder.ctx.log(message) : early.push(message)),
    );
    holder.ctx = new AppContext(userData, uiSettings, profileData);
    for (const message of early) holder.ctx.log(message);
    return holder.ctx;
  }

  private constructor(
    userData: string,
    uiSettings: UiSettings,
    readonly profileData: ProfileData,
  ) {
    this.userData = userData;
    this.uiSettings = uiSettings;
    this.prefs = readJson<Record<string, unknown>>(this.prefsFile, {});
    this.logDir = join(userData, 'logs');
    mkdirSync(this.logDir, { recursive: true });
    this.translucent = hostOs.translucentWindows && process.env['BONNIE_OPAQUE'] !== '1';
    this.iconPath = join(__dirname, '../../resources/icon.png');
    const forced = process.env['BONNIE_FORCE_THEME'];
    if (forced === 'light' || forced === 'dark') this.uiSettings = { ...this.uiSettings, theme: forced };
    this.applyTheme();

    this.network = new NetworkGuard({
      cacheDir: userData,
      blockingEnabled: () => this.pref('blocking', true),
      httpsFirstEnabled: () => this.pref('httpsFirst', true),
      onBlocked: (requestHost) => this.profileData.store.privacyStats.record(requestHost, 'tracker'),
      log: (message) => this.log(message),
    });
    this.downloads = new DownloadManager(
      this.profileData.store,
      (filename, done, recorded, warning) => {
        // Downloads of private windows and agent sessions are not part of the history and are
        // not announced in the windows of the profile.
        if (!recorded) {
          // A private download has no entry to carry a warning: it is said in the private windows, without the name.
          if (done && warning) {
            for (const controller of this.windows) {
              if (controller.isPrivate && controller.agentId === null) controller.send({ type: 'toast', message: t('downloads.toast.privateUnmarked') });
            }
          }
          return;
        }
        this.broadcastPages({ type: 'downloads-changed' });
        if (!done) return;
        const message = t(warning ? 'downloads.toast.doneUnmarked' : 'downloads.toast.done', { filename });
        for (const controller of this.windows) if (!controller.isPrivate) controller.send({ type: 'toast', message });
      },
      (message) => this.log(message),
    );
    this.updater = new Updater(
      (message) => this.log(message),
      () => this.broadcastPages({ type: 'data-changed' }),
      (version) => {
        for (const controller of this.windows) {
          controller.send({ type: 'toast', message: t('updates.toast.available', { version }) });
        }
      },
      onTestProfile(),
    );
    this.extensions = new ExtensionManager(join(userData, 'extensions'), this.profileSession(), (message) => this.log(message));

    nativeTheme.on('updated', () => this.broadcast());
    ipcMain.handle('bonnie:cmd', (event, command: UiCommand) => {
      const controller = [...this.windows].find((w) => w.ui.webContents === event.sender);
      if (!controller || typeof command !== 'object' || command === null || typeof command.type !== 'string') {
        throw new Error('Rejected command from an unknown sender');
      }
      return controller.handle(command);
    });
    registerPageBridge(this);
    registerAutofill(
      this.profileData.store,
      (id) => [...this.windows].some((w) => w.isPrivate && w.ownsWebContentsId(id)),
      (id) => ![...this.windows].some((w) => w.agentId === null && w.ownsWebContentsId(id)),
      (message) => this.log(message),
    );
    app.on('before-quit', () => {
      this.quitting = true;
      this.saveSessionNow();
    });
    this.log(`start version=${app.getVersion()} chromium=${process.versions.chrome} packaged=${app.isPackaged}`);
    // Log lines are in English whatever the language of the interface.
    const vaultMessage = vaultStatusMessage(this.vaultStatus(), 'en-US');
    if (vaultMessage) this.log(`vault status: ${vaultMessage}`);
    if (this.pref('blocking', true) && process.env['BONNIE_OFFLINE'] !== '1') void this.network.ensureEngine();
    void this.extensions.loadAll(
      process.env['BONNIE_OFFLINE'] === '1' ? undefined : { chromiumVersion: process.versions.chrome ?? '130.0.0.0' },
    );
    if (app.isPackaged) {
      if (process.env['BONNIE_NO_REGISTER'] !== '1') void registerAsBrowser();
      setTimeout(() => void this.updater.check('en-US').then((message) => this.log(`update check: ${message}`)), Number(process.env['BONNIE_UPDATE_DELAY_MS']) || 15_000);
    }
  }

  private get settingsFile(): string {
    return join(this.userData, 'ui-settings.json');
  }

  private get prefsFile(): string {
    return join(this.userData, 'prefs.json');
  }

  private get sessionFile(): string {
    return join(this.userData, 'session.json');
  }

  get data(): DataLayer {
    return this.profileData;
  }

  // ----------------------------------------------------------------- log

  /** Structured local log. Never pass secrets here; values come from fixed call sites. */
  log(message: string): void {
    const line = `${new Date().toISOString()} ${message}`;
    this.recentLog.push(line);
    if (this.recentLog.length > 500) this.recentLog.shift();
    try {
      const file = join(this.logDir, 'bonnie.log');
      if (existsSync(file) && statSync(file).size > LOG_ROTATE_BYTES) renameSync(file, join(this.logDir, 'bonnie.1.log'));
      appendFileSync(file, `${line}\n`);
    } catch {
      /* logging must never throw */
    }
  }

  logTail(count: number): string[] {
    return this.recentLog.slice(-count);
  }

  // --------------------------------------------------------------- prefs

  pref<T>(key: string, fallback: T): T {
    const value = this.prefs[key];
    return value === undefined || typeof value !== typeof fallback ? fallback : (value as T);
  }

  setPref(key: string, value: unknown): void {
    this.prefs = { ...this.prefs, [key]: value };
    writeJsonAtomic(this.prefsFile, this.prefs);
    this.broadcastPages({ type: 'data-changed' });
  }

  // ------------------------------------------------------------ sessions

  private prepare(ses: Session, isPrivate: boolean, agent = false, downloads: DownloadPolicy = { record: !isPrivate && !agent }): Session {
    if (this.prepared.has(ses)) return ses;
    this.prepared.add(ses);
    if (agent) {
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
    this.network.attach(ses);
    // Only downloads of the profile itself enter the downloads history.
    this.downloads.attach(ses, { ...downloads, record: downloads.record && !isPrivate && !agent });
    attachPermissions(ses, this.profileData.store, {
      persist: !isPrivate,
      granted: (contents, permission) => {
        if (permission !== 'pointerLock') return;
        for (const controller of this.windows) controller.pointerLockStarted(contents);
      },
    });
    return ses;
  }

  profile(): { id: string; name: string } {
    return currentProfile();
  }

  profileSession(): Session {
    return this.prepare(session.fromPartition(`persist:profile-${this.profile().id}`), false);
  }

  /** Prepares a session owned by something else (an agent session) with the browser's protocol and guards. */
  adoptSession(ses: Session, downloads?: DownloadPolicy): Session {
    return this.prepare(ses, true, true, downloads ?? { record: false });
  }

  // --------------------------------------------------------------- vault

  vaultStatus(): VaultStatus {
    return { recovery: this.profileData.vaultRecovery, unprotected: this.profileData.vaultUnprotected };
  }

  /**
   * The notice about the vault a window shows once: a reset in the run in which it happened,
   * an unprotected key the first time it is seen. Returns null once it was handed out.
   */
  takeVaultNotice(): string | null {
    if (this.vaultNoticeTaken) return null;
    this.vaultNoticeTaken = true;
    const status = this.vaultStatus();
    const notice = vaultNotice(status, this.pref('vaultUnprotectedNotified', false));
    if (status.unprotected !== this.pref('vaultUnprotectedNotified', false)) this.setPref('vaultUnprotectedNotified', status.unprotected);
    return notice;
  }

  createPrivateSession(): Session {
    return this.prepare(session.fromPartition(`private-${randomUUID()}`), true);
  }

  // ------------------------------------------------------------- windows

  openWindow(options: WindowOptions): BrowserWindowController {
    const controller = new BrowserWindowController(this, options);
    this.windows.add(controller);
    return controller;
  }

  controllerFor(contents: WebContents): BrowserWindowController | null {
    return [...this.windows].find((w) => w.ownsWebContents(contents)) ?? null;
  }

  openUrls(urls: string[]): void {
    const target = [...this.windows].find((w) => !w.isPrivate);
    if (!target) {
      this.openWindow({ urls });
      return;
    }
    for (const url of urls) target.addTab(url);
    if (target.win.isMinimized()) target.win.restore();
    target.win.focus();
  }

  restoreOrOpen(urls: string[]): void {
    const saved = readJson<{ windows: SavedWindow[] }>(this.sessionFile, { windows: [] });
    const windows = (saved.windows ?? []).filter((w) => w.tabs.length > 0);
    if (windows.length === 0) {
      this.openWindow({ urls });
      return;
    }
    windows.forEach((restore, index) => {
      const controller = this.openWindow({ restore });
      if (index === 0) for (const url of urls) controller.addTab(url);
    });
  }

  windowClosed(controller: BrowserWindowController): void {
    if (!this.quitting && !controller.isPrivate) {
      // Keep the last regular window so the next start restores it.
      const regular = [...this.windows].filter((w) => !w.isPrivate);
      if (regular.length === 1) this.saveSessionNow();
    }
    this.windows.delete(controller);
    if (!this.quitting && [...this.windows].some((w) => !w.isPrivate)) this.scheduleSessionSave();
  }

  quit(): void {
    this.quitting = true;
    this.saveSessionNow();
    app.quit();
  }

  scheduleSessionSave(): void {
    if (this.saveTimer || this.quitting) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSessionNow();
    }, 1500);
  }

  private saveSessionNow(): void {
    const windows = [...this.windows].filter((w) => !w.isPrivate && !w.win.isDestroyed()).map((w) => w.snapshot());
    if (windows.length > 0) this.lastSession = windows;
    try {
      writeJsonAtomic(this.sessionFile, { windows: this.lastSession });
    } catch {
      /* best effort: the profile directory may be going away during shutdown */
    }
  }

  // ------------------------------------------------------------ settings

  settings(): UiSettings {
    return this.uiSettings;
  }

  theme(): ThemeMode {
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  }

  updateSettings(patch: Partial<UiSettings>): void {
    const allowed = Object.keys(defaultUiSettings) as (keyof UiSettings)[];
    const clean: Partial<UiSettings> = {};
    for (const key of allowed) {
      if (key in patch && typeof patch[key] === typeof defaultUiSettings[key]) {
        (clean as Record<string, unknown>)[key] = patch[key];
      }
    }
    this.uiSettings = { ...this.uiSettings, ...clean };
    writeJsonAtomic(this.settingsFile, this.uiSettings);
    this.applyTheme();
    this.broadcast();
    this.broadcastPages({ type: 'data-changed' });
  }

  private applyTheme(): void {
    nativeTheme.themeSource = this.uiSettings.theme;
  }

  broadcast(): void {
    for (const controller of this.windows) controller.pushState();
    this.broadcastPages({ type: 'appearance', theme: this.theme(), accent: this.uiSettings.accent });
  }

  broadcastPages(event: { type: string; [key: string]: unknown }): void {
    for (const controller of this.windows) controller.sendToInternalPages(event);
  }

  // ------------------------------------------------------------ platform

  platformStatus(): { running: boolean; url: string; sessions: number } {
    const info = this.platform?.info();
    return { running: info?.running ?? false, url: info?.url ?? '', sessions: this.platform?.sessions() ?? 0 };
  }

  /** Brings the window of a visible agent session to the front; opens the dashboard otherwise. */
  focusAgentSession(id: string, fallback: BrowserWindowController): void {
    const owner = [...this.windows].find((w) => w.agentId === id);
    if (owner) {
      if (owner.win.isMinimized()) owner.win.restore();
      owner.win.focus();
    } else fallback.openInternal('dashboard');
  }

  platformInfo(): PlatformInfo {
    return this.platform?.info() ?? { running: false, url: '', apiKey: '', mcpCommand: '' };
  }

  platformRequest(method: string, path: string, body: unknown): Promise<unknown> {
    if (!this.platform) return Promise.reject(new Error(t('errors.platformNotRunning')));
    return this.platform.request(method, path, body);
  }
}
