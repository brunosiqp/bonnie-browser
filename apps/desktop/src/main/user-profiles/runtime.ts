import type { BrowserStore } from '@bonnie/browser-core';
import type { Session, WebContents } from 'electron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { t, type LanguageSetting } from '../../shared/i18n';
import { defaultUiSettings, type ThemeMode, type UiSettings, type UserProfileSummary } from '../../shared/types';
import { vaultNotice, vaultStatusMessage, type VaultStatus } from '../../shared/vault-notice';
import { NoStoredData, UserProfileData, type DataLayer } from '../data';
import { DownloadManager, type DownloadPolicy } from '../services/downloads';
import { ExtensionManager } from '../services/extensions';
import type { NetworkGuard, NetworkScope } from '../services/network';
import { prepareSession } from '../session-setup';
import type { BrowserWindowController, SavedWindow } from '../window';
import { writeJsonAtomic } from './atomic-file';
import { userProfileDir, userProfileFiles, type UserProfileFiles } from './layout';
import { summaryOf, type UserProfileRegistry } from './registry';
import { privateSession, userSession } from './sessions';

/** The interface settings a user profile keeps for itself; the language belongs to the app. */
type StoredUiSettings = Omit<UiSettings, 'language'>;

/** What a window asks of whatever it belongs to: a user profile, or nothing at all. */
export interface WindowRuntime {
  /** Id of the user profile, or null for a window that belongs to none. */
  readonly userProfileId: string | null;
  readonly data: DataLayer;
  /** The store of the user profile, or null where nothing is stored. */
  readonly store: BrowserStore | null;
  readonly network: NetworkScope;
  summary(): UserProfileSummary | null;
  settings(): UiSettings;
  updateSettings(patch: Partial<UiSettings>): void;
  theme(): ThemeMode;
  pref<T>(key: string, fallback: T): T;
  /** The notice about the vault a window shows once, or null. */
  takeVaultNotice(): string | null;
  scheduleSessionSave(): void;
}

/** What a runtime needs from the app around it. */
export interface RuntimeHost {
  readonly userData: string;
  readonly registry: UserProfileRegistry;
  readonly network: NetworkGuard;
  /** The theme given by the environment for this run, when there is one. */
  readonly forcedTheme: ThemeMode | null;
  /** True when the app must not reach the network by itself. */
  readonly offline: boolean;
  log(message: string): void;
  language(): LanguageSetting;
  setLanguage(value: LanguageSetting): void;
  systemTheme(): ThemeMode;
  isQuitting(): boolean;
  /** The open windows that belong to a runtime. */
  windowsOf(runtime: WindowRuntime): BrowserWindowController[];
  /** The settings of a runtime changed; `everyWindow` when the change shows in all of them. */
  settingsChanged(runtime: WindowRuntime, everyWindow: boolean): void;
  /** Tells the internal pages open in the windows of a runtime that its data changed. */
  dataChanged(runtime: WindowRuntime, type?: string): void;
}

function readObject(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The settings in `patch` that are settings and have the right type. */
function cleanSettings(patch: Partial<UiSettings>): Partial<UiSettings> {
  const clean: Partial<UiSettings> = {};
  for (const key of Object.keys(defaultUiSettings) as (keyof UiSettings)[]) {
    if (key in patch && typeof patch[key] === typeof defaultUiSettings[key]) (clean as Record<string, unknown>)[key] = patch[key];
  }
  return clean;
}

function withoutLanguage(settings: Partial<UiSettings>): Partial<StoredUiSettings> {
  const { language: _language, ...rest } = settings;
  return rest;
}

/** The windows saved for a user profile, read without opening it. */
export function readSavedWindows(dir: string): SavedWindow[] {
  const saved = readObject(userProfileFiles(dir).savedSession)['windows'];
  if (!Array.isArray(saved)) return [];
  return (saved as SavedWindow[]).filter((entry) => entry && Array.isArray(entry.tabs) && entry.tabs.length > 0);
}

/**
 * One user profile while it is open: its store and vault, its browsing session on disk, its
 * downloads, extensions, settings and saved windows. Everything here lives in the folder of
 * the user profile and is reached only through a window that belongs to it. Opened on first
 * use and kept until the app quits.
 */
export class UserProfileRuntime implements WindowRuntime {
  readonly userProfileId: string;
  readonly session: Session;
  readonly downloads: DownloadManager;
  readonly extensions: ExtensionManager;
  readonly network: NetworkScope;
  private readonly files: UserProfileFiles;
  private prefs: Record<string, unknown>;
  private saveTimer: NodeJS.Timeout | null = null;
  private lastSnapshot: SavedWindow[] = [];
  private vaultNoticeTaken = false;

  static async open(host: RuntimeHost, id: string): Promise<UserProfileRuntime> {
    if (!host.registry.get(id)) throw new Error('Unknown user profile');
    const dir = userProfileDir(host.userData, id);
    mkdirSync(dir, { recursive: true });
    const stored = { ...withoutLanguage(defaultUiSettings), ...withoutLanguage(cleanSettings(readObject(userProfileFiles(dir).uiSettings) as Partial<UiSettings>)) } as StoredUiSettings;
    const holder: { runtime?: UserProfileRuntime } = {};
    const data = await UserProfileData.open(
      dir,
      () => holder.runtime?.settings().searchEngine ?? stored.searchEngine,
      (message) => host.log(`user profile ${id}: ${message}`),
    );
    holder.runtime = new UserProfileRuntime(host, id, dir, data, stored);
    return holder.runtime;
  }

  private constructor(
    private readonly host: RuntimeHost,
    id: string,
    readonly dir: string,
    readonly data: UserProfileData,
    private ui: StoredUiSettings,
  ) {
    this.userProfileId = id;
    this.files = userProfileFiles(dir);
    this.prefs = readObject(this.files.prefs);
    if (host.forcedTheme) this.ui = { ...this.ui, theme: host.forcedTheme };
    this.network = host.network.createScope({
      blockingEnabled: () => this.pref('blocking', true),
      httpsFirstEnabled: () => this.pref('httpsFirst', true),
      onBlocked: (requestHost) => this.store.privacyStats.record(requestHost, 'tracker'),
    });
    this.downloads = new DownloadManager(
      this.store,
      (filename, done, recorded, warning) => this.downloadChanged(filename, done, recorded, warning),
      (message) => host.log(`user profile ${id}: ${message}`),
    );
    this.session = this.prepare(userSession(dir), false);
    this.extensions = new ExtensionManager(this.files.extensions, this.session, (message) => host.log(`user profile ${id}: ${message}`));
    // Log lines are in English whatever the language of the interface.
    const vaultMessage = vaultStatusMessage(this.vaultStatus(), 'en-US');
    if (vaultMessage) host.log(`user profile ${id}: vault status: ${vaultMessage}`);
    if (this.pref('blocking', true) && !host.offline) void host.network.ensureEngine();
    void this.extensions.loadAll(host.offline ? undefined : { chromiumVersion: process.versions.chrome ?? '130.0.0.0' });
  }

  get store(): BrowserStore {
    return this.data.store;
  }

  summary(): UserProfileSummary {
    const entry = this.host.registry.get(this.userProfileId);
    if (!entry) throw new Error('The user profile is no longer registered');
    return summaryOf(entry);
  }

  // ------------------------------------------------------------ sessions

  private prepare(ses: Session, isPrivate: boolean): Session {
    return prepareSession(ses, {
      agent: false,
      guard: this.host.network,
      scope: this.network,
      downloads: this.downloads,
      // Only downloads of the user profile itself enter its downloads list.
      downloadPolicy: { record: !isPrivate },
      store: this.store,
      rememberPermissions: !isPrivate,
      pointerLockGranted: (contents) => this.pointerLockGranted(contents),
    });
  }

  /** A fresh in-memory session for a private window of this user profile. */
  createPrivateSession(): Session {
    return this.prepare(privateSession(), true);
  }

  private pointerLockGranted(contents: WebContents): void {
    for (const controller of this.host.windowsOf(this)) controller.pointerLockStarted(contents);
  }

  private downloadChanged(filename: string, done: boolean, recorded: boolean, warning: string | null): void {
    const windows = this.host.windowsOf(this);
    // Downloads of private windows are not part of the list and are not announced in the
    // regular windows of the user profile.
    if (!recorded) {
      // A private download has no entry to carry a warning: it is said in the private windows, without the name.
      if (done && warning) {
        for (const controller of windows) if (controller.isPrivate) controller.send({ type: 'toast', message: t('downloads.toast.privateUnmarked') });
      }
      return;
    }
    this.host.dataChanged(this, 'downloads-changed');
    if (!done) return;
    const message = t(warning ? 'downloads.toast.doneUnmarked' : 'downloads.toast.done', { filename });
    for (const controller of windows) if (!controller.isPrivate) controller.send({ type: 'toast', message });
  }

  // ------------------------------------------------------------ settings

  settings(): UiSettings {
    return { ...this.ui, language: this.host.language() };
  }

  updateSettings(patch: Partial<UiSettings>): void {
    const clean = cleanSettings(patch);
    const language = clean.language;
    this.ui = { ...this.ui, ...withoutLanguage(clean) };
    writeJsonAtomic(this.files.uiSettings, this.ui);
    // The language is one for the whole app; everything else stays with this user profile.
    const languageChanged = language !== undefined && language !== this.host.language();
    if (languageChanged) this.host.setLanguage(language);
    this.host.settingsChanged(this, languageChanged);
  }

  theme(): ThemeMode {
    return this.ui.theme === 'system' ? this.host.systemTheme() : this.ui.theme;
  }

  pref<T>(key: string, fallback: T): T {
    const value = this.prefs[key];
    return value === undefined || typeof value !== typeof fallback ? fallback : (value as T);
  }

  setPref(key: string, value: unknown): void {
    this.prefs = { ...this.prefs, [key]: value };
    writeJsonAtomic(this.files.prefs, this.prefs);
    this.host.dataChanged(this);
  }

  // --------------------------------------------------------------- vault

  vaultStatus(): VaultStatus {
    return { recovery: this.data.vaultRecovery, unprotected: this.data.vaultUnprotected };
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

  // ------------------------------------------------------- saved windows

  /** The windows to open again for this user profile, as saved by the last run. */
  savedWindows(): SavedWindow[] {
    return readSavedWindows(this.dir);
  }

  scheduleSessionSave(): void {
    if (this.saveTimer || this.host.isQuitting()) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSessionNow();
    }, 1500);
  }

  /**
   * Writes the regular windows of this user profile. When none is left the last ones seen stay
   * saved, so the window that closed last opens again on the next start.
   */
  saveSessionNow(): void {
    const windows = this.host
      .windowsOf(this)
      .filter((w) => w.owner.kind === 'user' && !w.win.isDestroyed())
      .map((w) => w.snapshot());
    if (windows.length > 0) this.lastSnapshot = windows;
    this.writeSession(this.lastSnapshot);
  }

  /** Nothing of this user profile opens again on the next start: its windows were closed while the app went on. */
  forgetSession(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.lastSnapshot = [];
    this.writeSession([]);
  }

  private writeSession(windows: SavedWindow[]): void {
    try {
      writeJsonAtomic(this.files.savedSession, { windows });
    } catch {
      /* best effort: the folder may be going away during shutdown */
    }
  }
}

/**
 * What the window of an agent session belongs to: no user profile at all. It has no store, no
 * vault, no bookmarks or history, remembers no setting past its window and saves nothing. The
 * look of the window starts as a copy of the look the person last used.
 */
export class AgentRuntime implements WindowRuntime {
  readonly userProfileId = null;
  readonly store = null;
  readonly data: DataLayer;
  readonly network: NetworkScope;
  readonly downloads: DownloadManager;
  private ui: StoredUiSettings;

  constructor(
    private readonly host: RuntimeHost,
    look: Partial<UiSettings>,
  ) {
    this.ui = { ...withoutLanguage(defaultUiSettings), ...withoutLanguage(cleanSettings(look)), sidebarOpen: false, sidebarPanel: 'tabs', showBookmarksBar: false } as StoredUiSettings;
    this.data = new NoStoredData(() => this.ui.searchEngine);
    this.network = host.network.createScope({ blockingEnabled: () => true, httpsFirstEnabled: () => true, onBlocked: () => undefined });
    // Without a store nothing is ever listed; the files go where the agent session says.
    this.downloads = new DownloadManager(null, () => undefined, (message) => host.log(message));
  }

  /** Wires the session of an agent: no pages of the browser, no local files, no stored decision. */
  adopt(ses: Session, downloads: DownloadPolicy | undefined): Session {
    return prepareSession(ses, {
      agent: true,
      guard: this.host.network,
      scope: this.network,
      downloads: this.downloads,
      downloadPolicy: { ...downloads, record: false },
      store: null,
      rememberPermissions: false,
      pointerLockGranted: (contents) => {
        for (const controller of this.host.windowsOf(this)) controller.pointerLockStarted(contents);
      },
    });
  }

  summary(): null {
    return null;
  }

  settings(): UiSettings {
    return { ...this.ui, language: this.host.language() };
  }

  updateSettings(patch: Partial<UiSettings>): void {
    // Kept for this window only; the language of the app is not changed from here.
    this.ui = { ...this.ui, ...withoutLanguage(cleanSettings(patch)) };
    this.host.settingsChanged(this, false);
  }

  theme(): ThemeMode {
    return this.ui.theme === 'system' ? this.host.systemTheme() : this.ui.theme;
  }

  pref<T>(_key: string, fallback: T): T {
    return fallback;
  }

  takeVaultNotice(): null {
    return null;
  }

  scheduleSessionSave(): void {
    /* the window of an agent session is never saved */
  }
}
