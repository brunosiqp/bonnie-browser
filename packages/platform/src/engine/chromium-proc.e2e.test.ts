import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isProcessAlive } from '../util/process.js';
import { CdpClient, type CdpEvent } from './cdp-client.js';
import { ChromiumProcDriver } from './chromium-proc.js';
import type { DriverSession } from './driver.js';
import { resolveChromiumExecutable } from './resolve-executable.js';

/**
 * Driver tests against the real browsers installed on this machine. Each
 * installed browser (Chrome, Edge) gets its own run; missing ones are skipped.
 */

function installed(source: 'chrome' | 'edge'): string | null {
  // Hide every candidate that is not the wanted browser so the resolver falls through to it.
  const wanted = source === 'chrome' ? /google/i : /edge/i;
  try {
    const resolved = resolveChromiumExecutable({
      env: { ...process.env, BONNIE_CHROMIUM: '' },
      exists: (file) => wanted.test(file) && existsSync(file),
    });
    return resolved?.source === source ? resolved.path : null;
  } catch {
    return null;
  }
}

interface ProcessSnapshot {
  commandLines: string[];
  listeners: string[];
}

/** Command lines and listening TCP sockets of every process whose command line mentions `needle`. */
function inspectProcesses(needle: string): ProcessSnapshot | null {
  if (process.platform !== 'win32') return null;
  const script = [
    `$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -notlike 'powershell*' -and $_.CommandLine -like '*${needle}*' })`,
    '$ids = @($procs | ForEach-Object { [int]$_.ProcessId })',
    '$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains [int]$_.OwningProcess } | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" })',
    '@{ commandLines = @($procs | ForEach-Object { $_.CommandLine }); listeners = $listeners } | ConvertTo-Json -Compress',
  ].join('; ');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const parsed = JSON.parse(out) as { commandLines?: string[] | string; listeners?: string[] | string };
  const list = (value: string[] | string | undefined): string[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
  return { commandLines: list(parsed.commandLines), listeners: list(parsed.listeners) };
}

// Off Windows one browser is enough; the second run is for the two that ship there.
const browsers = (['chrome', 'edge'] as const)
  .filter((name) => process.platform === 'win32' || name === 'chrome')
  .map((name) => ({ name, executable: installed(name) }));

describe.each(browsers)('chromium-proc over a debugging pipe ($name)', ({ executable }) => {
  let workDir: string;
  let userDataDir: string;
  let session: DriverSession;

  const collect = (client: CdpClient): CdpEvent[] => {
    const events: CdpEvent[] = [];
    client.onEvent((event) => events.push(event));
    return events;
  };

  beforeAll(async () => {
    if (!executable) return;
    workDir = mkdtempSync(path.join(tmpdir(), 'bonnie-pipe-'));
    userDataDir = path.join(workDir, 'user-data');
    const driver = new ChromiumProcDriver({
      executablePath: executable,
      // Neither the driver options nor the session may bring a port back.
      extraArgs: ['--remote-debugging-port=9333', '/remote-debugging-address=0.0.0.0'],
    });
    session = await driver.launch({
      sessionId: 'pipe-test',
      workDir,
      userDataDir,
      headless: true,
      viewport: { width: 800, height: 600 },
      proxy: null,
      popupBlocker: true,
      disableWebSecurity: false,
      fullscreen: false,
      extraArgs: ['--remote-debugging-port=9334', '--remote-allow-origins=*', '-remote-debugging-targets=x'],
    });
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  it.skipIf(!executable)('opens no TCP port and writes no DevToolsActivePort file', () => {
    expect(session.pid).toBeGreaterThan(0);
    expect(existsSync(path.join(userDataDir, 'DevToolsActivePort'))).toBe(false);
    const snapshot = inspectProcesses(path.basename(workDir));
    if (!snapshot) return;
    expect(snapshot.commandLines.length).toBeGreaterThan(0);
    expect(snapshot.commandLines.some((line) => line.includes('--remote-debugging-pipe'))).toBe(true);
    for (const line of snapshot.commandLines) {
      expect(line).not.toMatch(/remote-debugging-(port|address|targets)|remote-allow-origins/i);
    }
    expect(snapshot.listeners).toEqual([]);
  }, 60_000);

  it.skipIf(!executable)('describes the browser and its targets like the HTTP discovery endpoints', async () => {
    const version = await session.version();
    expect(Object.keys(version).sort()).toEqual(
      ['Browser', 'Protocol-Version', 'User-Agent', 'V8-Version', 'WebKit-Version', 'webSocketDebuggerUrl'].sort(),
    );
    expect(version['Browser']).toMatch(/^(Chrome|HeadlessChrome|Edg|Chromium)\/\d+/);
    expect(version['Protocol-Version']).toMatch(/^\d+\.\d+$/);
    expect(version['User-Agent']).toContain('Mozilla/5.0');
    expect(version['V8-Version']).toMatch(/^\d+\./);
    expect(version['WebKit-Version']).toMatch(/^537\.36 \(@[0-9a-f]+\)$/);
    expect(version['webSocketDebuggerUrl']).toMatch(/^\/devtools\/browser\/[0-9a-f-]+$/i);
    expect((await session.version())['webSocketDebuggerUrl']).toBe(version['webSocketDebuggerUrl']);

    const targets = await session.targets();
    const page = targets.find((target) => target['type'] === 'page');
    expect(page).toMatchObject({ type: 'page', url: 'about:blank' });
    expect(typeof page?.['title']).toBe('string');
    expect(page?.['webSocketDebuggerUrl']).toBe(`/devtools/page/${String(page?.['id'])}`);
  }, 60_000);

  it.skipIf(!executable)('gives every connection its own discovery, auto-attach and sessions', async () => {
    const a = new CdpClient(await session.connect());
    const b = new CdpClient(await session.connect('/devtools/browser/anything'));
    const eventsA = collect(a);
    const eventsB = collect(b);
    try {
      await a.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      await b.send('Target.setDiscoverTargets', { discover: true });
      const attached = eventsA.filter((event) => event.method === 'Target.attachedToTarget');
      const pageAttach = attached.find((event) => (event.params['targetInfo'] as { type?: string }).type === 'page');
      expect(pageAttach).toBeDefined();
      // Browser-level events arrive without a session id, as on a dedicated connection.
      expect(attached.every((event) => event.sessionId === undefined)).toBe(true);
      expect(eventsB.some((event) => event.method === 'Target.attachedToTarget')).toBe(false);
      expect(eventsB.some((event) => event.method === 'Target.targetCreated')).toBe(true);
      expect(eventsA.some((event) => event.method === 'Target.targetCreated')).toBe(false);

      // The same request id on both connections resolves independently.
      const [versionA, versionB] = await Promise.all([
        a.send<{ product: string }>('Browser.getVersion'),
        b.send<{ product: string }>('Browser.getVersion'),
      ]);
      expect(versionA.product).toBe(versionB.product);

      // A's auto-attached page session works for A and does not exist for B.
      const pageSession = String(pageAttach?.params['sessionId']);
      const sum = await a.send<{ result: { value: number } }>('Runtime.evaluate', { expression: '20 + 22' }, pageSession);
      expect(sum.result.value).toBe(42);
      await expect(b.send('Runtime.evaluate', { expression: '1' }, pageSession)).rejects.toMatchObject({ code: -32001 });

      // B attaches on its own and gets a different session for the same page.
      const targetId = String((pageAttach?.params['targetInfo'] as { targetId: string }).targetId);
      const own = await b.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      expect(own.sessionId).not.toBe(pageSession);
      const viaB = await b.send<{ result: { value: string } }>('Runtime.evaluate', { expression: 'location.href' }, own.sessionId);
      expect(viaB.result.value).toBe('about:blank');
      await expect(a.send('Runtime.evaluate', { expression: '1' }, own.sessionId)).rejects.toMatchObject({ code: -32001 });

      // Closing one connection leaves the browser and the other connection alone.
      a.close();
      const after = await b.send<{ result: { value: number } }>('Runtime.evaluate', { expression: '6 * 7' }, own.sessionId);
      expect(after.result.value).toBe(42);
      expect(isProcessAlive(session.pid as number)).toBe(true);
    } finally {
      a.close();
      b.close();
    }
  }, 60_000);

  it.skipIf(!executable)('connects to a page path and carries multi-megabyte messages both ways', async () => {
    const page = (await session.targets()).find((target) => target['type'] === 'page');
    const client = new CdpClient(await session.connect(String(page?.['webSocketDebuggerUrl'])));
    try {
      const title = await client.send<{ result: { value: string } }>('Runtime.evaluate', { expression: 'location.href' });
      expect(title.result.value).toBe('about:blank');
      const size = 12 * 1024 * 1024;
      const big = await client.send<{ result: { value: string } }>('Runtime.evaluate', {
        expression: `'x'.repeat(${size})`,
        returnByValue: true,
      });
      expect(big.result.value.length).toBe(size);
      const echoed = await client.send<{ result: { value: number } }>('Runtime.evaluate', {
        expression: `(${JSON.stringify('y'.repeat(4 * 1024 * 1024))}).length`,
      });
      expect(echoed.result.value).toBe(4 * 1024 * 1024);
    } finally {
      client.close();
    }
    await expect(session.connect('/devtools/page/does-not-exist')).rejects.toThrow();
  }, 60_000);

  it.skipIf(!executable)('closes every connection and the whole process tree on shutdown', async () => {
    const client = new CdpClient(await session.connect());
    let closed = false;
    client.onClose(() => {
      closed = true;
    });
    const pid = session.pid as number;
    await session.close();
    expect(closed).toBe(true);
    expect(isProcessAlive(pid)).toBe(false);
    expect(inspectProcesses(path.basename(workDir))?.commandLines ?? []).toEqual([]);
    await expect(session.connect()).rejects.toThrow();
  }, 60_000);
});
