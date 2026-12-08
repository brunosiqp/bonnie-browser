import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '../errors.js';
import { ProfileStore } from '../profiles/profile-store.js';
import {
  DEFAULT_SESSION_DEFAULTS,
  redactSessionConfig,
  resolveSessionSettings,
  type PlatformSessionDefaults,
  type ResolvedSessionSettings,
  type SessionConfig,
} from '../schema/session-config.js';
import type { Store } from '../store/store.js';
import { ensureDir, removeDir } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { CdpClient } from './cdp-client.js';
import { BrowserController } from './controller.js';
import type { DriverSession, SessionDriver } from './driver.js';

export type SessionPhase = 'queued' | 'provisioning' | 'configuring' | 'ready' | 'terminated';

export interface ManagedSession {
  readonly id: string;
  readonly driverName: string;
  readonly config: SessionConfig;
  readonly settings: ResolvedSessionSettings;
  readonly createdAt: Date;
  readonly apiKeyId: string | null;
  readonly workDir: string;
  readonly userDataDir: string;
  /** Resolves once the session is ready; rejects when it could not be started. */
  readonly ready: Promise<ManagedSession>;
  phase: SessionPhase;
  readyAt: Date | null;
  tags: string[];
  /** Open client connections (CDP gateway and live view). Drives the idle timeout. */
  connections: number;
  driverSession: DriverSession | null;
  controller: BrowserController | null;
  /** Extra profile to store when the session ends (`POST /v1/profiles`). */
  saveProfileAs: string | null;
  error: string | null;
}

/** Lifecycle hooks. Each one is awaited; a failing hook never blocks the session. */
export interface SessionHooks {
  /**
   * Runs right before the driver is launched. May append switches to
   * `launch.extraArgs`. Unlike the other hooks, an error thrown here aborts the launch.
   */
  onLaunching?(session: ManagedSession, launch: { extraArgs: string[] }): void | Promise<void>;
  /** The browser is up and the controller is attached; the session is not yet ready. */
  onConfiguring?(session: ManagedSession): void | Promise<void>;
  onReady?(session: ManagedSession): void | Promise<void>;
  /** The session is about to stop; the browser is still running. */
  onTerminating?(session: ManagedSession, reason: string): void | Promise<void>;
  onTerminated?(session: ManagedSession, reason: string): void | Promise<void>;
}

export interface SessionEngineOptions {
  store: Store;
  defaults?: Partial<PlatformSessionDefaults>;
  /** Sessions that may be alive at once. Defaults to 10. */
  maxConcurrentSessions?: number;
  defaultDriver?: string;
}

export interface CreateSessionOptions {
  driver?: string;
  apiKeyId?: string | null;
}

interface Internal extends ManagedSession {
  idleTimer: NodeJS.Timeout | null;
  maxTimer: NodeJS.Timeout | null;
  terminating: Promise<void> | null;
  started: Promise<void> | null;
  cancelled: boolean;
  lockedProfiles: string[];
}

/** Owns the session lifecycle: `queued → provisioning → configuring → ready → terminated`. */
export class SessionEngine {
  readonly profiles: ProfileStore;
  readonly defaults: PlatformSessionDefaults;
  private readonly store: Store;
  private readonly drivers = new Map<string, SessionDriver>();
  private readonly sessions = new Map<string, Internal>();
  private readonly hooks: SessionHooks[] = [];
  private readonly configResolvers: Array<(config: SessionConfig) => SessionConfig> = [];
  private readonly profileLocks = new Map<string, string>();
  private readonly maxConcurrentSessions: number;
  private defaultDriver: string;

  constructor(options: SessionEngineOptions) {
    this.store = options.store;
    this.defaults = { ...DEFAULT_SESSION_DEFAULTS, ...options.defaults };
    this.maxConcurrentSessions = options.maxConcurrentSessions ?? 10;
    this.defaultDriver = options.defaultDriver ?? 'chromium-proc';
    this.profiles = new ProfileStore(options.store);
  }

  registerDriver(name: string, driver: SessionDriver): void {
    this.drivers.set(name, driver);
  }

  driver(name: string): SessionDriver | undefined {
    return this.drivers.get(name);
  }

  driverNames(): string[] {
    return [...this.drivers.keys()];
  }

  addHooks(hooks: SessionHooks): void {
    this.hooks.push(hooks);
  }

  /** Registers a function that may rewrite a session configuration before it is validated. */
  addConfigResolver(resolver: (config: SessionConfig) => SessionConfig): void {
    this.configResolvers.push(resolver);
  }

  get(id: string): ManagedSession | undefined {
    return this.sessions.get(id);
  }

  /** Live session in the `ready` phase, or an API error describing why not. */
  requireReady(id: string): ManagedSession & { controller: BrowserController; driverSession: DriverSession } {
    const session = this.sessions.get(id);
    if (!session) {
      if (this.store.getSession(id)) throw new ApiError(400, 'The session is not running.');
      throw ApiError.notFound('Session not found.');
    }
    if (session.phase !== 'ready' || !session.controller || !session.driverSession) {
      throw new ApiError(400, 'The session is not ready yet.');
    }
    return session as ManagedSession & { controller: BrowserController; driverSession: DriverSession };
  }

  list(): ManagedSession[] {
    return [...this.sessions.values()];
  }

  isProfileLocked(name: string): boolean {
    return this.profileLocks.has(name);
  }

  /**
   * Marks sessions left over from a previous run as terminated and removes
   * their working directories.
   */
  async recover(): Promise<void> {
    for (const record of this.store.listSessions({ activeOnly: true })) {
      this.store.updateSession(record.id, {
        status: 'terminated',
        endedAt: new Date().toISOString(),
        endReason: 'platform_restarted',
      });
      this.store.addSessionEvent(record.id, 'terminated', { reason: 'platform_restarted' });
      this.store.revokeSessionTokens(record.id);
    }
    for (const profile of this.store.listProfiles()) {
      if (profile.status === 'pending') {
        const stored = await this.profiles.hasData(profile.name);
        if (stored) this.store.upsertProfile({ ...profile, status: 'ready' });
        else this.store.deleteProfile(profile.name);
      }
    }
    const entries = await readdir(this.store.paths.sessions, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !this.sessions.has(entry.name))
        .map((entry) => removeDir(path.join(this.store.paths.sessions, entry.name))),
    );
  }

  /**
   * Registers a session and starts it in the background. Validation problems
   * (unknown driver, locked profile, concurrency limit) are thrown right away.
   */
  enqueue(requested: SessionConfig, options: CreateSessionOptions = {}): ManagedSession {
    const config = this.configResolvers.reduce((current, resolve) => resolve(current), requested);
    const driverName = options.driver ?? this.defaultDriver;
    const driver = this.drivers.get(driverName);
    if (!driver) throw ApiError.badRequest(`Unknown session driver: ${driverName}`);
    const settings = resolveSessionSettings(config, this.defaults);

    if (settings.headless && !driver.capabilities.headless) {
      throw ApiError.badRequest(`The ${driverName} driver does not support headless sessions.`);
    }
    if (this.sessions.size >= this.maxConcurrentSessions) {
      throw ApiError.concurrencyLimited(
        `Concurrent session limit reached (${this.maxConcurrentSessions}). End a session before starting another.`,
      );
    }
    const lockedProfiles: string[] = [];
    if (settings.profileName) {
      if (!driver.capabilities.profiles) {
        throw ApiError.badRequest(`The ${driverName} driver does not support profiles.`);
      }
      const holder = this.profileLocks.get(settings.profileName);
      if (holder) {
        throw ApiError.conflict(`Profile "${settings.profileName}" is in use by session ${holder}.`);
      }
      if (!this.store.getProfile(settings.profileName) && !settings.profilePersist) {
        throw ApiError.notFound(`Profile "${settings.profileName}" not found.`);
      }
      lockedProfiles.push(settings.profileName);
    }

    const id = newId();
    const workDir = path.join(this.store.paths.sessions, id);
    for (const name of lockedProfiles) this.profileLocks.set(name, id);

    let resolveReady!: (session: ManagedSession) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<ManagedSession>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Callers that only poll must not trigger an unhandled rejection.
    ready.catch(() => undefined);

    const session: Internal = {
      id,
      driverName,
      config,
      settings,
      createdAt: new Date(),
      apiKeyId: options.apiKeyId ?? null,
      workDir,
      userDataDir: path.join(workDir, 'user-data'),
      ready,
      phase: 'queued',
      readyAt: null,
      tags: settings.tags,
      connections: 0,
      driverSession: null,
      controller: null,
      saveProfileAs: null,
      error: null,
      idleTimer: null,
      maxTimer: null,
      terminating: null,
      started: null,
      cancelled: false,
      lockedProfiles,
    };
    this.sessions.set(id, session);
    this.store.insertSession({
      id,
      status: 'queued',
      driver: driverName,
      config: redactSessionConfig(config),
      tags: settings.tags,
      headless: settings.headless,
      recording: settings.recording,
      proxy: settings.proxy !== null,
      profileName: settings.profileName,
      apiKeyId: session.apiKeyId,
      createdAt: session.createdAt.toISOString(),
    });
    this.store.addSessionEvent(id, 'queued');

    setImmediate(() => {
      this.run(session, driver).then(
        () => resolveReady(session),
        (error: unknown) => rejectReady(error instanceof Error ? error : new Error(String(error))),
      );
    });
    return session;
  }

  /** Creates a session and waits until it is ready. */
  async create(config: SessionConfig, options: CreateSessionOptions = {}): Promise<ManagedSession> {
    return this.enqueue(config, options).ready;
  }

  private setPhase(session: Internal, phase: SessionPhase): void {
    session.phase = phase;
    this.store.updateSession(session.id, { status: phase });
    this.store.addSessionEvent(session.id, phase);
  }

  private async run(session: Internal, driver: SessionDriver): Promise<void> {
    session.started = this.start(session, driver);
    try {
      await session.started;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      session.error = session.cancelled ? null : message;
      await this.terminate(session.id, session.cancelled ? 'cancelled' : 'launch_failed');
      throw error instanceof ApiError ? error : new ApiError(500, `Failed to start the session: ${message}`);
    }
  }

  private async start(session: Internal, driver: SessionDriver): Promise<void> {
    {
      this.assertNotCancelled(session);
      this.setPhase(session, 'provisioning');
      await ensureDir(session.userDataDir);
      if (session.settings.profileName) {
        await this.profiles.restoreInto(session.settings.profileName, session.userDataDir);
      }
      const launch = { extraArgs: [] as string[] };
      for (const hooks of this.hooks) await hooks.onLaunching?.(session, launch);
      this.assertNotCancelled(session);
      const driverSession = await driver.launch({
        extraArgs: launch.extraArgs,
        sessionId: session.id,
        workDir: session.workDir,
        userDataDir: session.userDataDir,
        headless: session.settings.headless,
        viewport: session.settings.viewport,
        proxy: session.settings.proxy,
        popupBlocker: session.settings.popupBlocker,
        disableWebSecurity: session.settings.disableWebSecurity,
        fullscreen: session.settings.fullscreen,
      });
      session.driverSession = driverSession;
      this.store.updateSession(session.id, { pid: driverSession.pid });
      driverSession.onExit(() => void this.terminate(session.id, 'browser_exited'));
      this.assertNotCancelled(session);

      this.setPhase(session, 'configuring');
      const controller = new BrowserController(new CdpClient(await driverSession.connect()), {
        trace: session.settings.recording,
      });
      session.controller = controller;
      await controller.start();
      await this.runHooks('onConfiguring', session);
      if (session.settings.initialUrl) {
        await controller
          .navigate(controller.requireActivePage(), session.settings.initialUrl, { partialOnTimeout: true })
          .catch(() => undefined);
      }
      this.assertNotCancelled(session);

      session.readyAt = new Date();
      this.store.updateSession(session.id, { readyAt: session.readyAt.toISOString() });
      this.setPhase(session, 'ready');
      if (session.settings.maxDurationMs !== null) {
        session.maxTimer = setTimeout(
          () => void this.terminate(session.id, 'max_duration'),
          session.settings.maxDurationMs,
        );
        session.maxTimer.unref();
      }
      this.armIdleTimer(session);
      await this.runHooks('onReady', session);
    }
  }

  private assertNotCancelled(session: Internal): void {
    if (session.cancelled) throw new ApiError(409, 'The session was ended before it became ready.');
  }

  private async runHooks(name: keyof SessionHooks, session: Internal, reason = ''): Promise<void> {
    for (const hooks of this.hooks) {
      const hook = hooks[name];
      if (!hook) continue;
      try {
        await (hook as (session: ManagedSession, reason: string) => void | Promise<void>).call(
          hooks,
          session,
          reason,
        );
      } catch {
        // Hooks are best effort by contract.
      }
    }
  }

  // ------------------------------------------------------- idle accounting

  private armIdleTimer(session: Internal): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = null;
    if (session.phase !== 'ready' || session.connections > 0) return;
    if (session.settings.idleTimeoutMs === null) return;
    session.idleTimer = setTimeout(
      () => void this.terminate(session.id, 'idle_timeout'),
      session.settings.idleTimeoutMs,
    );
    session.idleTimer.unref();
  }

  /** A client connected; the idle countdown stops until the last one leaves. */
  connectionOpened(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.connections += 1;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }

  connectionClosed(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.connections = Math.max(0, session.connections - 1);
    if (session.connections === 0) this.armIdleTimer(session);
  }

  /** Activity through the REST API restarts the idle countdown. */
  touch(id: string): void {
    const session = this.sessions.get(id);
    if (session) this.armIdleTimer(session);
  }

  // ------------------------------------------------------------ mutation

  setTags(id: string, tags: string[]): boolean {
    const unique = [...new Set(tags)];
    const session = this.sessions.get(id);
    if (session) session.tags = unique;
    if (!this.store.getSession(id)) return false;
    this.store.updateSession(id, { tags: unique });
    return true;
  }

  /** Stores the session's browser state under `name` when the session ends. */
  requestProfileSave(id: string, name: string): void {
    const session = this.sessions.get(id);
    if (!session || session.phase === 'terminated' || session.terminating) {
      throw ApiError.notFound('Session not found or not running.');
    }
    const driver = this.drivers.get(session.driverName);
    if (!driver?.capabilities.profiles) {
      throw new ApiError(501, `The ${session.driverName} driver does not support profiles.`);
    }
    if (session.saveProfileAs && session.saveProfileAs !== name) {
      throw ApiError.conflict(`The session is already being saved as profile "${session.saveProfileAs}".`);
    }
    session.saveProfileAs = name;
    if (!session.lockedProfiles.includes(name)) {
      session.lockedProfiles.push(name);
      this.profileLocks.set(name, id);
    }
  }

  // ---------------------------------------------------------- termination

  /** Ends a session. Safe to call more than once and at any phase. */
  terminate(id: string, reason = 'requested'): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return Promise.resolve();
    session.terminating ??= this.doTerminate(session, reason);
    return session.terminating;
  }

  async terminateAll(reason = 'requested'): Promise<number> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.terminate(id, reason)));
    return ids.length;
  }

  private async doTerminate(session: Internal, reason: string): Promise<void> {
    session.cancelled = true;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.maxTimer) clearTimeout(session.maxTimer);
    session.idleTimer = null;
    session.maxTimer = null;
    this.store.addSessionEvent(session.id, 'terminating', { reason });
    // Never race a launch that is still in flight: wait until it settles so
    // the browser it may have started is known and can be stopped.
    if (session.started) await session.started.catch(() => undefined);

    await this.runHooks('onTerminating', session, reason);
    session.controller?.close();
    session.controller = null;
    const driverSession = session.driverSession;
    if (driverSession) {
      await driverSession.close().catch(() => undefined);
    }
    session.driverSession = null;

    const toSave = new Set<string>();
    if (session.settings.profileName && session.settings.profilePersist) toSave.add(session.settings.profileName);
    if (session.saveProfileAs) toSave.add(session.saveProfileAs);
    for (const name of toSave) {
      const existing = this.store.getProfile(name);
      try {
        if (!driverSession) throw new Error('the browser never started');
        await this.profiles.saveFrom(session.userDataDir, name);
        this.store.upsertProfile({
          name,
          description: existing?.description ?? null,
          source: 'session',
          sessionId: session.id,
          status: 'ready',
        });
        this.store.addSessionEvent(session.id, 'profile_saved', { name });
      } catch (error) {
        this.store.addSessionEvent(session.id, 'profile_save_failed', {
          name,
          error: error instanceof Error ? error.message : String(error),
        });
        // A profile that never got any data must not linger as "pending".
        if (existing?.status === 'pending' && !(await this.profiles.hasData(name))) this.store.deleteProfile(name);
      }
    }
    for (const name of session.lockedProfiles) {
      if (this.profileLocks.get(name) === session.id) this.profileLocks.delete(name);
    }

    await removeDir(session.workDir);
    session.phase = 'terminated';
    this.sessions.delete(session.id);
    this.store.updateSession(session.id, {
      status: 'terminated',
      endedAt: new Date().toISOString(),
      endReason: reason,
      error: session.error,
    });
    this.store.addSessionEvent(session.id, 'terminated', { reason });
    this.store.revokeSessionTokens(session.id);
    await this.runHooks('onTerminated', session, reason);
  }
}
