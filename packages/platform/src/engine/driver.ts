/**
 * Driver contract. A driver knows how to bring up one isolated browsing
 * environment and how to open raw DevTools Protocol connections to it. The
 * engine, gateway, live view and recorder only ever talk to this interface,
 * so a second driver (for example one backed by a visible tab) can be
 * registered from the outside with `engine.registerDriver(name, driver)`.
 */

/** A raw, message-oriented DevTools Protocol connection (JSON text frames). */
export interface CdpTransport {
  send(message: string): void;
  onMessage(listener: (message: string) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

export interface DriverCapabilities {
  /** `Target.createBrowserContext` / `Target.createTarget` are available. */
  newContexts: boolean;
  /** The driver owns a user data directory that can be saved as a profile. */
  profiles: boolean;
  /** The session can run without a visible window. */
  headless: boolean;
}

export interface DriverLaunchOptions {
  sessionId: string;
  /** Empty directory owned by the session; removed by the engine afterwards. */
  workDir: string;
  /** User data directory to use, already seeded by the engine when a profile is restored. */
  userDataDir: string;
  headless: boolean;
  viewport: { width: number; height: number };
  proxy: { server: string; username?: string; password?: string } | null;
  popupBlocker: boolean;
  disableWebSecurity: boolean;
  fullscreen: boolean;
  /** Extra command line switches or driver specific flags. */
  extraArgs?: string[];
}

export interface DriverExit {
  code: number | null;
  signal: string | null;
}

export interface DriverSession {
  /** Operating system process id of the browser, when the driver owns one. */
  readonly pid: number | null;
  /**
   * Opens a new protocol connection. Without `path` the connection goes to the
   * browser endpoint; with a path such as `/devtools/page/<id>` it goes to that
   * target. Drivers that expose a single target may ignore the path.
   */
  connect(path?: string): Promise<CdpTransport>;
  /** Equivalent of the DevTools `/json/version` document. */
  version(): Promise<Record<string, unknown>>;
  /** Equivalent of the DevTools `/json/list` document. */
  targets(): Promise<Array<Record<string, unknown>>>;
  /** Called once when the browser goes away on its own. */
  onExit(listener: (exit: DriverExit) => void): void;
  /** Stops the browser and everything it started. Must be idempotent. */
  close(): Promise<void>;
}

export interface SessionDriver {
  readonly name: string;
  readonly capabilities: DriverCapabilities;
  launch(options: DriverLaunchOptions): Promise<DriverSession>;
}
