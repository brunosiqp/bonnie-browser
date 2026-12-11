import { app, ipcMain, nativeTheme, type WebContents } from 'electron';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { t, type LanguageSetting } from '../shared/i18n';
import type { PlatformInfo } from '../shared/page-api';
import type { ThemeMode, UiCommand, UiSettings } from '../shared/types';
import { AppSettings } from './app-settings';
import { hasLegacyData, migrateLegacyData } from './migration';
import { hostOs } from './os';
import { registerPageBridge } from './pages';
import { registerAutofill } from './services/autofill';
import { registerAsBrowser } from './services/default-browser';
import { NetworkGuard } from './services/network';
import { onTestProfile } from './profile-location';
import { Updater } from './services/updater';
import { userProfileDir } from './user-profiles/layout';
import { UserProfileRegistry } from './user-profiles/registry';
import { AgentRuntime, UserProfileRuntime, readSavedWindows, type RuntimeHost, type WindowRuntime } from './user-profiles/runtime';
import { BrowserWindowController, type SavedWindow, type WindowOptions } from './window';

/** Hooks the agent platform registers once it has started. */
export interface PlatformHooks {
  info(): PlatformInfo;
  sessions(): number;
  /** Sessions that are starting or running, newest first. */
  live(): { id: string; title: string; url: string; driver: string; phase: string }[];
  request(method: string, path: string, body: unknown): Promise<unknown>;
}

const LOG_ROTATE_BYTES = 2 * 1024 * 1024;

/**
 * The app as a whole: what is the same for every window (log, language, updater, request
 * guard, agent platform) and the list of open windows. Personal data is not here: it belongs
 * to a user profile and is reached through the runtime a window is bound to.
 */
export class AppContext implements RuntimeHost {
  readonly windows = new Set<BrowserWindowController>();
  readonly translucent: boolean;
  readonly iconPath: string;
  readonly logDir: string;
  readonly network: NetworkGuard;
  readonly updater: Updater;
  readonly forcedTheme: ThemeMode | null;
  readonly offline = process.env['BONNIE_OFFLINE'] === '1';
  platform: PlatformHooks | null = null;
  /** The user profiles that are open, by id. Opened on first use, kept until the app quits. */
  private readonly runtimes = new Map<string, UserProfileRuntime>();
  private readonly opening = new Map<string, Promise<UserProfileRuntime>>();
  private readonly recentLog: string[] = [];
  private quitting = false;
  /** The theme of the system, as last seen while no user profile imposed its own. */
  private systemDark: boolean;
  /** The runtime whose theme the pages currently follow: that of the window used last. */
  private themeRuntime: WindowRuntime | null = null;
  private lastFocused: BrowserWindowController | null = null;

  static async create(): Promise<AppContext> {
    const userData = app.getPath('userData');
    mkdirSync(userData, { recursive: true });
    const early: string[] = [];
    const loaded = UserProfileRegistry.load(userData, (message) => early.push(message));
    if (!loaded.existed && hasLegacyData(userData)) {
      // Data of version 1.0.x is never read or moved from here; the migration owns it.
      const result = await migrateLegacyData(userData);
      early.push(`legacy data: migration ${result.status}: ${result.detail}`);
      if (result.status === 'done') loaded.registry = UserProfileRegistry.load(userData, (message) => early.push(message)).registry;
    }
    const ctx = new AppContext(userData, AppSettings.load(userData), loaded.registry);
    for (const message of early) ctx.log(message);
    return ctx;
  }

  private constructor(
    readonly userData: string,
    readonly appSettings: AppSettings,
    readonly registry: UserProfileRegistry,
  ) {
    this.logDir = join(userData, 'logs');
    mkdirSync(this.logDir, { recursive: true });
    this.translucent = hostOs.translucentWindows && process.env['BONNIE_OPAQUE'] !== '1';
    this.iconPath = join(__dirname, '../../resources/icon.png');
    const forced = process.env['BONNIE_FORCE_THEME'];
    this.forcedTheme = forced === 'light' || forced === 'dark' ? forced : null;
    this.systemDark = nativeTheme.shouldUseDarkColors;

    this.network = new NetworkGuard({
      cacheDir: userData,
      // Every session is attached with the scope of its owner; these are never asked.
      blockingEnabled: () => true,
      httpsFirstEnabled: () => true,
      onBlocked: () => undefined,
      log: (message) => this.log(message),
    });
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

    nativeTheme.on('updated', () => {
      if (nativeTheme.themeSource === 'system') this.systemDark = nativeTheme.shouldUseDarkColors;
      this.broadcast();
    });
    ipcMain.handle('bonnie:cmd', (event, command: UiCommand) => {
      const controller = [...this.windows].find((w) => w.ui.webContents === event.sender);
      if (!controller || typeof command !== 'object' || command === null || typeof command.type !== 'string') {
        throw new Error('Rejected command from an unknown sender');
      }
      return controller.handle(command);
    });
    registerPageBridge(this);
    registerAutofill(
      (id) => {
        // Only a tab of a window that belongs to a user profile is served, from that user profile alone.
        const controller = [...this.windows].find((w) => w.ownsWebContentsId(id));
        if (!controller || (controller.owner.kind !== 'user' && controller.owner.kind !== 'private')) return null;
        const runtime = this.runtimes.get(controller.owner.profileId);
        return runtime ? { userProfileId: runtime.userProfileId, store: runtime.store, isPrivate: controller.isPrivate } : null;
      },
      (message) => this.log(message),
    );
    app.on('before-quit', () => {
      this.quitting = true;
      for (const runtime of this.runtimes.values()) runtime.saveSessionNow();
    });
    this.log(`start version=${app.getVersion()} chromium=${process.versions.chrome} packaged=${app.isPackaged}`);
    if (app.isPackaged) {
      if (process.env['BONNIE_NO_REGISTER'] !== '1') void registerAsBrowser();
      setTimeout(() => void this.updater.check('en-US').then((message) => this.log(`update check: ${message}`)), Number(process.env['BONNIE_UPDATE_DELAY_MS']) || 15_000);
    }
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

  // ------------------------------------------------------- user profiles

  /**
   * The user profile to open when nothing says which: the one used last. A data directory
   * without any gets one here, named in the language of the interface and marked for review,
   * so the app opens as it always did.
   */
  defaultUserProfileId(): string {
    const known = this.registry.list();
    const lastUsed = this.registry.lastUsed;
    if (lastUsed && known.some((entry) => entry.id === lastUsed)) return lastUsed;
    if (known[0]) return known[0].id;
    const created = this.registry.create({ displayName: t('userProfiles.defaultName'), needsReview: true });
    this.log(`user profile ${created.id} created for a data directory without any`);
    return created.id;
  }

  /** The runtime of a user profile, opened on first use. */
  runtime(id: string): Promise<UserProfileRuntime> {
    const open = this.runtimes.get(id);
    if (open) return Promise.resolve(open);
    let pending = this.opening.get(id);
    if (!pending) {
      pending = UserProfileRuntime.open(this, id)
        .then((runtime) => {
          this.runtimes.set(id, runtime);
          this.log(`user profile ${id} opened`);
          return runtime;
        })
        .finally(() => this.opening.delete(id));
      this.opening.set(id, pending);
    }
    return pending;
  }

  /** The runtime of a user profile when it is open already. */
  openRuntime(id: string): UserProfileRuntime | null {
    return this.runtimes.get(id) ?? null;
  }

  // ------------------------------------------------------- runtime host

  language(): LanguageSetting {
    return this.appSettings.language;
  }

  setLanguage(value: LanguageSetting): void {
    this.appSettings.setLanguage(value);
  }

  systemTheme(): ThemeMode {
    return this.systemDark ? 'dark' : 'light';
  }

  isQuitting(): boolean {
    return this.quitting;
  }

  windowsOf(runtime: WindowRuntime): BrowserWindowController[] {
    return [...this.windows].filter((w) => w.runtime === runtime);
  }

  settingsChanged(runtime: WindowRuntime, everyWindow: boolean): void {
    if (this.themeRuntime === null || this.themeRuntime === runtime) this.followTheme(runtime);
    this.broadcast(everyWindow ? undefined : runtime);
    this.broadcastPages({ type: 'data-changed' }, everyWindow ? undefined : runtime);
  }

  dataChanged(runtime: WindowRuntime, type = 'data-changed'): void {
    this.broadcastPages({ type }, runtime);
  }

  /**
   * Chromium has one colour scheme for the whole app, so web pages follow the theme of the
   * window used last; the browser chrome and the pages of the browser follow the theme of
   * their own user profile whichever window has the focus.
   */
  private followTheme(runtime: WindowRuntime): void {
    this.themeRuntime = runtime;
    const wanted = runtime.settings().theme;
    if (nativeTheme.themeSource !== wanted) nativeTheme.themeSource = wanted;
    // Back on the theme of the system, what it is now is read again: no event tells of a
    // change that happened while a user profile imposed its own.
    if (wanted === 'system') this.systemDark = nativeTheme.shouldUseDarkColors;
  }

  // ------------------------------------------------------------- windows

  /**
   * Opens a window for its owner. The user profile of a regular or private window must be
   * open already; `openUserWindow` opens it first when it may not be.
   */
  openWindow(options: WindowOptions): BrowserWindowController {
    const { owner } = options;
    let controller: BrowserWindowController;
    if (owner.kind === 'agent') {
      const runtime = new AgentRuntime(this, this.lookForAgentWindows());
      controller = new BrowserWindowController(this, runtime, runtime.adopt(owner.session, owner.downloads), options);
    } else if (owner.kind === 'user' || owner.kind === 'private') {
      const runtime = this.runtimes.get(owner.profileId);
      if (!runtime) throw new Error('The user profile of the window is not open');
      const session = owner.kind === 'user' ? runtime.session : (options.privateSession ?? runtime.createPrivateSession());
      controller = new BrowserWindowController(this, runtime, session, options);
    } else {
      throw new Error('Guest windows are not available');
    }
    this.windows.add(controller);
    if (this.themeRuntime === null) this.followTheme(controller.runtime);
    return controller;
  }

  /** Opens a window of a user profile, opening the user profile first when needed. */
  async openUserWindow(profileId: string, options: { urls?: string[]; restore?: SavedWindow; isPrivate?: boolean } = {}): Promise<BrowserWindowController> {
    await this.runtime(profileId);
    const { isPrivate, ...rest } = options;
    return this.openWindow({ owner: { kind: isPrivate ? 'private' : 'user', profileId }, ...rest });
  }

  /** Opens a window in the user profile the person used last. */
  openInLastUsed(options: { urls?: string[]; isPrivate?: boolean } = {}): void {
    void this.openUserWindow(this.defaultUserProfileId(), options).catch((error: unknown) => this.log(`window could not be opened: ${String(error)}`));
  }

  /** The look a window of an agent session starts with: that of the user profile used last, when it is open. */
  private lookForAgentWindows(): Partial<UiSettings> {
    const lastUsed = this.registry.lastUsed;
    const runtime = (lastUsed ? this.runtimes.get(lastUsed) : undefined) ?? [...this.runtimes.values()][0];
    if (!runtime) return {};
    const { theme, accent, toolbarLayout, windowControls } = runtime.settings();
    return { theme, accent, toolbarLayout, windowControls };
  }

  controllerFor(contents: WebContents): BrowserWindowController | null {
    return [...this.windows].find((w) => w.ownsWebContents(contents)) ?? null;
  }

  windowFocused(controller: BrowserWindowController): void {
    this.lastFocused = controller;
    this.followTheme(controller.runtime);
    if (controller.owner.kind === 'user') this.registry.setLastUsed(controller.owner.profileId);
  }

  /**
   * Opens addresses handed to the app from outside. With a username they open in that user
   * profile; without one in the regular window used last, or in the user profile used last.
   */
  openUrls(urls: string[], username?: string): void {
    const wanted = username ? this.registry.findByUsername(username) : null;
    if (username && !wanted) this.log('a user profile asked for on the command line does not exist; the one used last is opened');
    const regular = [...this.windows].filter((w) => w.owner.kind === 'user' && (!wanted || w.runtime.userProfileId === wanted.id));
    const target = this.lastFocused && regular.includes(this.lastFocused) ? this.lastFocused : regular[0];
    if (!target || urls.length === 0) {
      void this.openUserWindow(wanted?.id ?? target?.runtime.userProfileId ?? this.defaultUserProfileId(), { urls }).catch((error: unknown) =>
        this.log(`window could not be opened: ${String(error)}`),
      );
      return;
    }
    for (const url of urls) target.addTab(url);
    if (target.win.isMinimized()) target.win.restore();
    target.win.focus();
  }

  /**
   * Opens the app: the windows every user profile had open when the app last quit, or a new
   * window in the user profile used last. Addresses from the command line go to the user
   * profile named there, or to the first window opened.
   */
  async start(urls: string[], username?: string): Promise<void> {
    const wanted = username ? this.registry.findByUsername(username) : null;
    if (username && !wanted) this.log('a user profile asked for on the command line does not exist; the one used last is opened');
    const fallback = wanted?.id ?? this.defaultUserProfileId();
    let pending = urls;
    let opened = 0;
    for (const entry of this.registry.list()) {
      let saved: SavedWindow[];
      try {
        saved = readSavedWindows(userProfileDir(this.userData, entry.id));
      } catch {
        saved = [];
      }
      for (const restore of saved) {
        try {
          const controller = await this.openUserWindow(entry.id, { restore });
          opened++;
          if (pending.length > 0 && (!wanted || wanted.id === entry.id)) {
            for (const url of pending) controller.addTab(url);
            pending = [];
          }
        } catch (error) {
          this.log(`user profile ${entry.id}: a saved window could not be opened: ${String(error)}`);
        }
      }
    }
    if (opened === 0 || pending.length > 0 || (wanted && !this.windowsOfUserProfile(wanted.id).length)) await this.openUserWindow(fallback, { urls: pending });
  }

  private windowsOfUserProfile(id: string): BrowserWindowController[] {
    return [...this.windows].filter((w) => w.owner.kind === 'user' && w.owner.profileId === id);
  }

  windowClosed(controller: BrowserWindowController): void {
    this.windows.delete(controller);
    if (this.lastFocused === controller) this.lastFocused = null;
    if (this.quitting || controller.owner.kind !== 'user') return;
    const runtime = this.runtimes.get(controller.owner.profileId);
    if (!runtime) return;
    if (this.windowsOfUserProfile(controller.owner.profileId).length > 0) runtime.scheduleSessionSave();
    // The last regular window of the app stays saved, so the next start opens it again. A
    // user profile closed while another one stays open was closed on purpose.
    else if ([...this.windows].some((w) => w.owner.kind === 'user')) runtime.forgetSession();
    else runtime.saveSessionNow();
  }

  quit(): void {
    this.quitting = true;
    for (const runtime of this.runtimes.values()) runtime.saveSessionNow();
    app.quit();
  }

  /** Sends the window state again: to the windows of one runtime, or to all of them. */
  broadcast(runtime?: WindowRuntime): void {
    for (const controller of this.windows) {
      if (runtime && controller.runtime !== runtime) continue;
      controller.pushState();
      controller.sendToInternalPages({ type: 'appearance', theme: controller.runtime.theme(), accent: controller.runtime.settings().accent });
    }
  }

  /** Tells the pages of the browser something changed: in the windows of one runtime, or in all of them. */
  broadcastPages(event: { type: string; [key: string]: unknown }, runtime?: WindowRuntime): void {
    for (const controller of this.windows) if (!runtime || controller.runtime === runtime) controller.sendToInternalPages(event);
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
