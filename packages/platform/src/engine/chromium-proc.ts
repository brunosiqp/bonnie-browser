import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { killProcessTree, killProcessTreeSync, waitForExit } from '../util/process.js';
import { CdpMux } from './cdp-mux.js';
import { createPipeTransport } from './cdp-pipe.js';
import type {
  CdpTransport,
  DriverCapabilities,
  DriverExit,
  DriverLaunchOptions,
  DriverSession,
  SessionDriver,
} from './driver.js';
import { resolveChromiumExecutable } from './resolve-executable.js';

export interface ChromiumProcDriverOptions {
  /** Explicit browser executable. Falls back to `BONNIE_CHROMIUM`, Chrome, then Edge. */
  executablePath?: string;
  /** Milliseconds to wait for the debugging endpoint. Defaults to 30 s. */
  launchTimeoutMs?: number;
  /** Milliseconds to wait for a graceful shutdown before killing the tree. Defaults to 5 s. */
  closeTimeoutMs?: number;
  /** Switches appended to every launch. */
  extraArgs?: string[];
}

/** Browser processes started by this module that are still alive. */
const livePids = new Set<number>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Last line of defence: never leave browser processes behind the host.
  process.once('exit', () => {
    for (const pid of livePids) killProcessTreeSync(pid);
  });
}

/** Chromium only honours the last `--disable-features`; fold repeated switches into the first one. */
function mergeFeatureSwitches(args: string[]): string[] {
  const prefix = '--disable-features=';
  const features = args.filter((arg) => arg.startsWith(prefix)).flatMap((arg) => arg.slice(prefix.length).split(','));
  if (features.length === 0) return args;
  const merged = `${prefix}${[...new Set(features.filter(Boolean))].join(',')}`;
  const first = args.findIndex((arg) => arg.startsWith(prefix));
  return args.flatMap((arg, index) => (index === first ? [merged] : arg.startsWith(prefix) ? [] : [arg]));
}

/**
 * Switches that would open or redirect a debugging endpoint. The driver owns
 * the only one (the pipe), so these are never accepted from configuration.
 */
const RESERVED_DEBUGGING_SWITCHES = new Set([
  'remote-debugging-port',
  'remote-debugging-address',
  'remote-debugging-pipe',
  'remote-debugging-io-pipes',
  'remote-debugging-socket-name',
  'remote-debugging-targets',
  'remote-allow-origins',
]);

/** True for any spelling Chromium accepts of a reserved switch: `--name`, `-name`, `/name`, with or without a value. */
export function isReservedDebuggingSwitch(arg: string): boolean {
  const match = /^\s*(?:--|-|\/)([^=\s]+)/.exec(arg);
  return match !== null && RESERVED_DEBUGGING_SWITCHES.has((match[1] as string).toLowerCase());
}

export function buildChromiumArgs(options: DriverLaunchOptions, extra: string[] = []): string[] {
  const args = [
    // The protocol runs over inherited pipe handles; no TCP port is opened.
    '--remote-debugging-pipe',
    `--user-data-dir=${options.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-breakpad',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--noerrdialogs',
    '--disable-features=Translate,MediaRouter,OptimizationHints,DialMediaRouteProvider',
    `--window-size=${options.viewport.width},${options.viewport.height}`,
  ];
  if (process.platform === 'linux') args.push('--password-store=basic');
  if (process.platform === 'darwin') args.push('--use-mock-keychain');
  if (options.headless) args.push('--headless=new', '--hide-scrollbars', '--mute-audio');
  else if (options.fullscreen) args.push('--start-fullscreen');
  if (options.proxy) args.push(`--proxy-server=${options.proxy.server}`);
  if (!options.popupBlocker) args.push('--disable-popup-blocking');
  if (options.disableWebSecurity) args.push('--disable-web-security', '--disable-site-isolation-trials');
  for (const arg of [...extra, ...(options.extraArgs ?? [])]) {
    if (!isReservedDebuggingSwitch(arg)) args.push(arg);
  }
  args.push('about:blank');
  return mergeFeatureSwitches(args);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** `Browser.getVersion` in the shape of the DevTools `/json/version` document. */
export function toVersionDocument(version: Record<string, unknown>, browserTargetId: string): Record<string, unknown> {
  const userAgent = asString(version['userAgent']);
  const webkit = /AppleWebKit\/([\d.]+)/.exec(userAgent)?.[1] ?? '537.36';
  return {
    Browser: asString(version['product']),
    'Protocol-Version': asString(version['protocolVersion']),
    'User-Agent': userAgent,
    'V8-Version': asString(version['jsVersion']),
    'WebKit-Version': `${webkit} (${asString(version['revision'])})`,
    // A path, not a URL: there is no socket to connect to. The gateway turns it into its own address.
    webSocketDebuggerUrl: `/devtools/browser/${browserTargetId}`,
  };
}

/** One `Target.getTargets` entry in the shape of a DevTools `/json/list` entry. */
export function toTargetDocument(info: Record<string, unknown>): Record<string, unknown> {
  const id = asString(info['targetId']);
  return {
    description: '',
    id,
    title: asString(info['title']),
    type: asString(info['type']),
    url: asString(info['url']),
    webSocketDebuggerUrl: `/devtools/page/${id}`,
  };
}

const PAGE_PATH = /^\/devtools\/page\/([^/?#]+)/;

class ChromiumProcSession implements DriverSession {
  private exitListeners: Array<(exit: DriverExit) => void> = [];
  private exited: DriverExit | null = null;
  private closing: Promise<void> | null = null;
  private browserTargetId: string | null = null;

  constructor(
    private readonly child: ChildProcess,
    private readonly mux: CdpMux,
    private readonly closeTimeoutMs: number,
  ) {
    child.once('exit', (code, signal) => {
      this.exited = { code, signal };
      if (child.pid) livePids.delete(child.pid);
      this.mux.close();
      if (!this.closing) for (const listener of this.exitListeners) listener(this.exited);
    });
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  connect(targetPath?: string): Promise<CdpTransport> {
    const targetId = targetPath ? PAGE_PATH.exec(targetPath)?.[1] : undefined;
    return targetId ? this.mux.openTargetClient(targetId) : this.mux.openBrowserClient();
  }

  async version(): Promise<Record<string, unknown>> {
    const version = await this.mux.command('Browser.getVersion', {}, 5000);
    if (!this.browserTargetId) {
      const answer = await this.mux
        .command<{ targetInfo?: { targetId?: string } }>('Target.getTargetInfo', {}, 5000)
        .catch(() => null);
      this.browserTargetId = answer?.targetInfo?.targetId || randomUUID();
    }
    return toVersionDocument(version, this.browserTargetId);
  }

  async targets(): Promise<Array<Record<string, unknown>>> {
    const { targetInfos } = await this.mux.command<{ targetInfos?: Array<Record<string, unknown>> }>(
      'Target.getTargets',
      {},
      5000,
    );
    return (targetInfos ?? []).map(toTargetDocument);
  }

  onExit(listener: (exit: DriverExit) => void): void {
    this.exitListeners.push(listener);
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    const pid = this.child.pid;
    if (!pid) return;
    if (!this.exited && !this.mux.isClosed) {
      // Ask for a clean exit first so cookies and storage are flushed to disk.
      this.mux.command('Browser.close', {}, this.closeTimeoutMs).catch(() => undefined);
      await this.waitForChildExit(this.closeTimeoutMs);
    }
    this.mux.close();
    // Helpers (renderers, GPU, crash handler) can outlive the main process.
    await killProcessTree(pid);
    if (!this.exited) {
      await this.waitForChildExit(5000);
    }
    await waitForExit(pid, 3000);
    livePids.delete(pid);
  }

  private waitForChildExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** Resolves once the browser answers on the pipe; rejects when it exits or stays silent. */
function waitUntilReady(child: ChildProcess, mux: CdpMux, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const exitedEarly = (): Error =>
      new Error(`Browser exited during start-up (code ${child.exitCode ?? child.signalCode}).`);
    const onExit = (): void => reject(exitedEarly());
    child.once('exit', onExit);
    mux.command('Browser.getVersion', {}, timeoutMs).then(
      () => {
        child.off('exit', onExit);
        resolve();
      },
      () => {
        child.off('exit', onExit);
        const gone = child.exitCode !== null || child.signalCode !== null;
        // A closed pipe without an exit code yet still means the browser is going away.
        if (gone) reject(exitedEarly());
        else if (mux.isClosed) reject(new Error('The browser closed its debugging pipe during start-up.'));
        else reject(new Error('Timed out waiting for the browser debugging endpoint.'));
      },
    );
  });
}

/**
 * `chromium-proc`: every session is its own Chromium-family process with a
 * dedicated user data directory. The DevTools Protocol runs over a private
 * pipe to that process (`--remote-debugging-pipe`), so the browser opens no
 * debugging port; the only way in from outside is the authenticated gateway.
 * The single pipe is shared by every protocol client through `CdpMux`.
 */
export class ChromiumProcDriver implements SessionDriver {
  readonly name = 'chromium-proc';
  readonly capabilities: DriverCapabilities = { newContexts: true, profiles: true, headless: true };

  constructor(private readonly options: ChromiumProcDriverOptions = {}) {}

  /** Path of the executable this driver would launch, or null when none is installed. */
  executable(): string | null {
    return resolveChromiumExecutable({ executablePath: this.options.executablePath })?.path ?? null;
  }

  async launch(options: DriverLaunchOptions): Promise<DriverSession> {
    const executable = this.executable();
    if (!executable) {
      throw new Error(
        'No Chromium-family browser was found. Install Google Chrome or Microsoft Edge, or set BONNIE_CHROMIUM.',
      );
    }
    installExitHook();
    const child = spawn(executable, buildChromiumArgs(options, this.options.extraArgs), {
      // The browser reads protocol messages from fd 3 and writes them to fd 4.
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // A dedicated process group lets POSIX systems signal the whole tree.
      detached: process.platform !== 'win32',
    });
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    await spawned;
    if (child.pid) livePids.add(child.pid);
    const mux = new CdpMux(
      createPipeTransport(child.stdio[3] as unknown as Writable, child.stdio[4] as unknown as Readable),
    );
    try {
      await waitUntilReady(child, mux, this.options.launchTimeoutMs ?? 30_000);
      return new ChromiumProcSession(child, mux, this.options.closeTimeoutMs ?? 5000);
    } catch (error) {
      mux.close();
      if (child.pid) {
        await killProcessTree(child.pid);
        await waitForExit(child.pid, 3000);
        livePids.delete(child.pid);
      }
      throw error;
    }
  }
}
