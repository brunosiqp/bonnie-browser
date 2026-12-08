import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocket } from 'ws';
import { delay } from '../util/ids.js';
import { killProcessTree, killProcessTreeSync, waitForExit } from '../util/process.js';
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

export function buildChromiumArgs(options: DriverLaunchOptions, extra: string[] = []): string[] {
  const args = [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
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
  args.push(...extra, ...(options.extraArgs ?? []));
  args.push('about:blank');
  return mergeFeatureSwitches(args);
}

async function readDevToolsActivePort(
  userDataDir: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ port: number; browserPath: string }> {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Browser exited during start-up (code ${child.exitCode ?? child.signalCode}).`);
    }
    try {
      const content = await readFile(file, 'utf8');
      const [portLine, pathLine] = content.split(/\r?\n/);
      const port = Number(portLine);
      if (Number.isInteger(port) && port > 0 && pathLine && pathLine.startsWith('/')) {
        return { port, browserPath: pathLine.trim() };
      }
    } catch {
      // Not written yet.
    }
    if (Date.now() > deadline) throw new Error('Timed out waiting for the browser debugging endpoint.');
    await delay(25);
  }
}

function getJson(port: number, route: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: route, timeout: 5000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error as Error);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Timed out talking to the browser.')));
    request.on('error', reject);
  });
}

function openWebSocketTransport(url: string): Promise<CdpTransport> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    let opened = false;
    const messageListeners: Array<(message: string) => void> = [];
    const closeListeners: Array<() => void> = [];
    socket.on('open', () => {
      opened = true;
      resolve({
        send: (message) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(message);
        },
        onMessage: (listener) => void messageListeners.push(listener),
        onClose: (listener) => void closeListeners.push(listener),
        close: () => socket.close(),
      });
    });
    socket.on('message', (data) => {
      const text = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : data.toString();
      for (const listener of messageListeners) listener(text);
    });
    socket.on('close', () => {
      for (const listener of closeListeners) listener();
    });
    socket.on('error', (error) => {
      if (!opened) reject(error);
    });
  });
}

class ChromiumProcSession implements DriverSession {
  private exitListeners: Array<(exit: DriverExit) => void> = [];
  private exited: DriverExit | null = null;
  private closing: Promise<void> | null = null;

  constructor(
    private readonly child: ChildProcess,
    private readonly port: number,
    private readonly browserPath: string,
    private readonly closeTimeoutMs: number,
  ) {
    child.once('exit', (code, signal) => {
      this.exited = { code, signal };
      if (child.pid) livePids.delete(child.pid);
      if (!this.closing) for (const listener of this.exitListeners) listener(this.exited);
    });
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  connect(targetPath?: string): Promise<CdpTransport> {
    const route = targetPath && targetPath.startsWith('/devtools/') ? targetPath : this.browserPath;
    return openWebSocketTransport(`ws://127.0.0.1:${this.port}${route}`);
  }

  async version(): Promise<Record<string, unknown>> {
    return (await getJson(this.port, '/json/version')) as Record<string, unknown>;
  }

  async targets(): Promise<Array<Record<string, unknown>>> {
    return (await getJson(this.port, '/json/list')) as Array<Record<string, unknown>>;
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
    if (!this.exited) {
      // Ask for a clean exit first so cookies and storage are flushed to disk.
      try {
        const transport = await this.connect();
        transport.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        await this.waitForChildExit(this.closeTimeoutMs);
        transport.close();
      } catch {
        // The endpoint is already gone; fall through to the hard kill.
      }
    }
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

/**
 * `chromium-proc`: every session is its own Chromium-family process with a
 * dedicated user data directory and a private debugging port on 127.0.0.1.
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
      stdio: 'ignore',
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
    try {
      const { port, browserPath } = await readDevToolsActivePort(
        options.userDataDir,
        child,
        this.options.launchTimeoutMs ?? 30_000,
      );
      return new ChromiumProcSession(child, port, browserPath, this.options.closeTimeoutMs ?? 5000);
    } catch (error) {
      if (child.pid) {
        await killProcessTree(child.pid);
        await waitForExit(child.pid, 3000);
        livePids.delete(child.pid);
      }
      throw error;
    }
  }
}
