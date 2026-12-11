import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ChromiumProcDriver } from './engine/chromium-proc.js';
import { createPlatform, type Platform } from './platform.js';
import { createZip } from './resources/zip.js';
import { isProcessAlive } from './util/process.js';

/**
 * End-to-end tests against a real Chrome or Edge installation. Everything runs
 * on loopback: the pages come from an HTTP server started by the test and the
 * browser profiles live in a temporary data directory.
 */

const executable = (() => {
  try {
    return new ChromiumProcDriver().executable();
  } catch {
    return null;
  }
})();

const MAIN_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Bonnie test page</title></head>
<body style="margin:0">
<h1>Hello Bonnie</h1>
<p>A <a href="/storage">link</a> to follow.</p>
<button id="btn" style="position:absolute;left:40px;top:140px;width:160px;height:50px">Click me</button>
<input id="name" style="position:absolute;left:40px;top:220px;width:220px;height:30px">
<script>
window.clicks = 0;
document.getElementById('btn').addEventListener('click', () => {
  window.clicks += 1;
  document.title = 'clicked ' + window.clicks;
  console.log('button clicked', window.clicks);
});
</script>
</body></html>`;

const STORAGE_PAGE = '<!doctype html><html><head><title>Storage</title></head><body><p>storage</p></body></html>';

async function waitFor<T>(probe: () => Promise<T> | T, timeoutMs = 10_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Ids of processes whose command line mentions `needle` (the test's own helpers excluded). */
function processesMatching(needle: string): string[] {
  try {
    if (process.platform === 'win32') {
      const script =
        `Get-CimInstance Win32_Process | Where-Object { $_.Name -notlike 'powershell*' -and $_.CommandLine -like '*${needle}*' }` +
        ' | ForEach-Object { $_.ProcessId }';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
      });
      return out.split(/\s+/).filter(Boolean);
    }
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    return out
      .split('\n')
      .filter((line) => line.includes(needle) && !line.includes('ps -eo'))
      .map((line) => line.trim().split(/\s+/)[0] as string);
  } catch {
    return [];
  }
}

function openSocket(url: string): Promise<{ socket: WebSocket; messages: Array<string | Buffer> }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const messages: Array<string | Buffer> = [];
    socket.on('message', (data, isBinary) => {
      messages.push(isBinary ? (data as Buffer) : data.toString());
    });
    socket.once('open', () => resolve({ socket, messages }));
    socket.once('unexpected-response', (_request, response) => {
      reject(Object.assign(new Error(`Unexpected response ${response.statusCode}`), { statusCode: response.statusCode }));
      socket.terminate();
    });
    socket.once('error', reject);
  });
}

describe.skipIf(!executable)('platform end to end (real browser)', () => {
  let platform: Platform;
  let site: http.Server;
  let siteUrl: string;
  let dataDir: string;

  const api = (method: string, route: string, body?: unknown): Promise<Response> =>
    fetch(`${platform.url}${route}`, {
      method,
      headers: {
        'bonnie-api-key': platform.apiKey,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  const createSession = async (config: unknown): Promise<{ id: string; cdp_url: string; live_view_url: string }> => {
    const response = await api('POST', '/v1/sessions', config);
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { data: { id: string; cdp_url: string; live_view_url: string } }).data;
  };

  const sessionStatus = async (id: string): Promise<{ status: string; end_reason: string | null }> =>
    ((await (await api('GET', `/v1/sessions/${id}`)).json()) as { data: { status: string; end_reason: string | null } })
      .data;

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-e2e-'));
    site = http.createServer((request, response) => {
      const route = (request.url ?? '/').split('?')[0];
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(route === '/storage' ? STORAGE_PAGE : MAIN_PAGE);
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', () => resolve()));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    platform = createPlatform({ dataDir, port: 0 });
    await platform.start();
  }, 60_000);

  afterAll(async () => {
    await platform?.stop();
    await new Promise<void>((resolve) => site?.close(() => resolve()));
    if (dataDir) rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  it('generated an API key in the data directory and answers health checks', async () => {
    expect(platform.apiKey).toMatch(/^bk_/);
    expect(existsSync(path.join(dataDir, 'api-key'))).toBe(true);
    const health = await fetch(`${platform.url}/health`);
    expect(await health.json()).toEqual({ status: 'ok', version: '1.0.1' });
    expect((await fetch(`${platform.url}/v1/sessions`)).status).toBe(401);
  });

  it(
    'runs a session end to end: gateway, low-level control, live view, recording, clean shutdown',
    async () => {
      const session = await createSession({
        session: { tags: ['e2e'] },
        browser: { headless: { active: true }, viewport: { width: 1000, height: 700 } },
      });
      expect(session.cdp_url).toContain(`${platform.wsUrl}/cdp?sessionId=${session.id}&token=`);
      expect(session.live_view_url).toContain(`${platform.url}/live/${session.id}?token=`);
      const live = platform.engine.get(session.id);
      const pid = live?.driverSession?.pid as number;
      expect(pid).toBeGreaterThan(0);
      expect(isProcessAlive(pid)).toBe(true);
      expect(live?.userDataDir.startsWith(dataDir)).toBe(true);

      // --- Playwright through the gateway, using the HTTP discovery endpoint.
      const browser: Browser = await chromium.connectOverCDP(`${platform.url}/cdp/${session.id}`, {
        headers: { 'bonnie-api-key': platform.apiKey },
      });
      let page: Page;
      try {
        expect(platform.gateway.connectionCount(session.id)).toBe(1);
        const context = await browser.newContext();
        page = await context.newPage();
        await page.goto(siteUrl);
        expect(await page.title()).toBe('Bonnie test page');

        // A bad credential is refused by the gateway.
        await expect(
          chromium.connectOverCDP(`${platform.url}/cdp/${session.id}`, { headers: { 'bonnie-api-key': 'wrong' } }),
        ).rejects.toThrow();
        // A key in the URL is not a credential.
        await expect(chromium.connectOverCDP(`${platform.url}/cdp/${session.id}?apiKey=${platform.apiKey}`)).rejects.toThrow();

        // --- The active page is the one the client just opened.
        const pages = (await (await api('GET', `/v1/sessions/${session.id}/pages`)).json()) as {
          data: { count: number; items: Array<{ url: string; title: string }> };
        };
        expect(pages.data.items.some((item) => item.url.startsWith(siteUrl))).toBe(true);

        // --- A tool call on an isolated page does not steal the active page.
        const pdf = await api('POST', `/v1/tools/page-pdf?sessionId=${session.id}`, { url: `${siteUrl}/storage` });
        expect(pdf.status).toBe(200);
        expect(pdf.headers.get('content-type')).toContain('application/pdf');
        expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');

        // --- Low-level control: click by coordinates, click by selector, type, shortcut.
        const click = await api('POST', `/v1/sessions/${session.id}/mouse/click`, { x: 120, y: 165 });
        expect(await click.json()).toEqual({ status: 'success' });
        await waitFor(() => page.evaluate(() => (window as unknown as { clicks: number }).clicks === 1), 5000, 'click');

        expect((await api('POST', `/v1/sessions/${session.id}/mouse/click`, { selector: '#name' })).status).toBe(200);
        expect((await api('POST', `/v1/sessions/${session.id}/keyboard/type`, { text: 'Hello, Bonnie!' })).status).toBe(200);
        await waitFor(
          () => page.evaluate(() => (document.getElementById('name') as HTMLInputElement).value === 'Hello, Bonnie!'),
          5000,
          'typed text',
        );
        expect((await api('POST', `/v1/sessions/${session.id}/keyboard/shortcut`, { keys: ['Control', 'a'] })).status).toBe(200);
        const copied = (await (await api('POST', `/v1/sessions/${session.id}/copy`)).json()) as { text: string };
        expect(copied.text).toBe('Hello, Bonnie!');
        const clipboard = (await (await api('GET', `/v1/sessions/${session.id}/clipboard`)).json()) as { data: { text: string } };
        expect(clipboard.data.text).toBe('Hello, Bonnie!');
        expect((await api('POST', `/v1/sessions/${session.id}/paste`, { text: 'pasted' })).status).toBe(200);
        await waitFor(
          () => page.evaluate(() => (document.getElementById('name') as HTMLInputElement).value === 'pasted'),
          5000,
          'pasted text',
        );
        expect((await api('POST', `/v1/sessions/${session.id}/mouse/doubleClick`, { x: 120, y: 165 })).status).toBe(200);
        await waitFor(() => page.evaluate(() => (window as unknown as { clicks: number }).clicks === 3), 5000, 'double click');
        expect((await api('POST', `/v1/sessions/${session.id}/scroll`, { x: 300, y: 300, deltaY: 100 })).status).toBe(200);
        expect((await api('POST', `/v1/sessions/${session.id}/mouse/move`, { x: 10, y: 10 })).status).toBe(200);
        expect(
          (await api('POST', `/v1/sessions/${session.id}/drag-and-drop`, { startX: 300, startY: 400, endX: 400, endY: 450 })).status,
        ).toBe(200);
        expect((await api('POST', `/v1/sessions/${session.id}/mouse/click`, { selector: '#missing', timeout: 200 })).status).toBe(404);
        expect((await api('POST', `/v1/sessions/${session.id}/mouse/click`, {})).status).toBe(400);
        expect((await api('POST', `/v1/sessions/${session.id}/goto`, { url: 'file:///etc/passwd' })).status).toBe(400);

        // --- Screenshot.
        const screenshot = await api('GET', `/v1/sessions/${session.id}/screenshot`);
        expect(screenshot.status).toBe(200);
        expect(screenshot.headers.get('content-type')).toBe('image/png');
        const png = Buffer.from(await screenshot.arrayBuffer());
        expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        expect(png.length).toBeGreaterThan(1000);

        // --- The cdp_url from the creation response works as a raw WebSocket endpoint,
        //     and the gateway can inject platform events into it.
        const raw = await openSocket(session.cdp_url);
        expect(platform.gateway.connectionCount(session.id)).toBe(2);
        expect(platform.gateway.emit(session.id, 'Bonnie.downloadReady', { id: 'dl-1' })).toBe(2);
        raw.socket.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
        await waitFor(() => raw.messages.length >= 2, 5000, 'gateway messages');
        const parsed = raw.messages.map((message) => JSON.parse(String(message)) as Record<string, unknown>);
        expect(parsed).toContainEqual({ method: 'Bonnie.downloadReady', params: { id: 'dl-1' } });
        expect(parsed.some((message) => message['id'] === 1 && message['result'])).toBe(true);
        raw.socket.close();
        await waitFor(() => platform.gateway.connectionCount(session.id) === 1, 5000, 'gateway disconnect');

        // --- Live view with a read-only token: receives frames, cannot interact.
        const minted = (await (
          await api('POST', `/v1/sessions/${session.id}/tokens`, { scopes: ['live_view_read_only'] })
        ).json()) as { data: { live_view_read_only_url: string } };
        const readOnlyUrl = new URL(minted.data.live_view_read_only_url);
        const livePage = await fetch(readOnlyUrl);
        expect(livePage.status).toBe(200);
        expect(livePage.headers.get('content-security-policy')).toContain("default-src 'none'");
        const readOnlyToken = readOnlyUrl.searchParams.get('token') as string;
        const viewer = await openSocket(`${platform.wsUrl}/live/${session.id}/ws?token=${readOnlyToken}`);
        const frame = (await waitFor(
          () => viewer.messages.find((message): message is Buffer => Buffer.isBuffer(message)),
          10_000,
          'a live view frame',
        )) as Buffer;
        expect(frame.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
        expect(JSON.parse(String(viewer.messages[0]))).toMatchObject({ type: 'hello', readOnly: true });

        const clicksBefore = await page.evaluate(() => (window as unknown as { clicks: number }).clicks);
        viewer.socket.send(JSON.stringify({ type: 'mouse', action: 'down', x: 120, y: 165, button: 'left', clickCount: 1 }));
        viewer.socket.send(JSON.stringify({ type: 'mouse', action: 'up', x: 120, y: 165, button: 'left', clickCount: 1 }));
        await waitFor(
          () => viewer.messages.some((message) => typeof message === 'string' && message.includes('"read_only"')),
          5000,
          'the read-only refusal',
        );
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(await page.evaluate(() => (window as unknown as { clicks: number }).clicks)).toBe(clicksBefore);
        viewer.socket.close();
        // A read-only token is not a CDP credential.
        await expect(openSocket(`${platform.wsUrl}/cdp?token=${readOnlyToken}`)).rejects.toMatchObject({ statusCode: 403 });

        // --- An interactive, single-use token: works once, then 401.
        const single = (await (
          await api('POST', `/v1/sessions/${session.id}/tokens`, { scopes: ['live_view'], single_use: true })
        ).json()) as { data: { live_view_url: string } };
        const singleToken = new URL(single.data.live_view_url).searchParams.get('token') as string;
        const driverView = await openSocket(`${platform.wsUrl}/live/${session.id}/ws?token=${singleToken}`);
        driverView.socket.send(JSON.stringify({ type: 'mouse', action: 'down', x: 120, y: 165, button: 'left', clickCount: 1 }));
        driverView.socket.send(JSON.stringify({ type: 'mouse', action: 'up', x: 120, y: 165, button: 'left', clickCount: 1 }));
        await waitFor(
          () => page.evaluate((before) => (window as unknown as { clicks: number }).clicks === before + 1, clicksBefore),
          5000,
          'a click through the live view',
        );
        await expect(openSocket(`${platform.wsUrl}/live/${session.id}/ws?token=${singleToken}`)).rejects.toMatchObject({
          statusCode: 401,
        });
        expect((await fetch(single.data.live_view_url)).status).toBe(401);
        driverView.socket.close();
        // Live view sockets obey the same Origin rule as the API.
        await expect(
          new Promise((resolve, reject) => {
            const socket = new WebSocket(`${platform.wsUrl}/live/${session.id}/ws?token=${readOnlyToken}`, {
              origin: 'https://evil.example',
            });
            socket.once('open', resolve);
            socket.once('unexpected-response', (_request, response) => reject(new Error(String(response.statusCode))));
            socket.once('error', reject);
          }),
        ).rejects.toThrow('403');

        // --- Recording: one item while the session runs.
        const recordings = (await (await api('GET', `/v1/sessions/${session.id}/recordings`)).json()) as {
          data: { count: number; items: Array<{ id: string; is_primary: boolean; file_link: string }> };
        };
        expect(recordings.data.count).toBe(1);
        expect(recordings.data.items[0]).toMatchObject({ is_primary: true });
        expect((await api('POST', `/v1/sessions/${session.id}/recordings/pause`)).status).toBe(200);
        expect((await api('POST', `/v1/sessions/${session.id}/recordings/resume`)).status).toBe(200);
      } finally {
        await browser.close();
      }

      // --- DELETE ends the session and leaves no process behind.
      const ended = await api('DELETE', `/v1/sessions/${session.id}`);
      expect(await ended.json()).toEqual({ data: { status: 'success' } });
      expect(isProcessAlive(pid)).toBe(false);
      expect(processesMatching(session.id)).toEqual([]);
      expect(existsSync(path.join(dataDir, 'sessions', session.id))).toBe(false);
      expect(await sessionStatus(session.id)).toMatchObject({ status: 'terminated', end_reason: 'requested' });
      expect((await api('GET', `/v1/sessions/${session.id}/screenshot`)).status).toBe(400);
      await expect(openSocket(session.cdp_url)).rejects.toMatchObject({ statusCode: 401 });

      // --- The recording survives the session and can be downloaded.
      const finished = (await (await api('GET', `/v1/sessions/${session.id}/recordings`)).json()) as {
        data: { count: number; items: Array<{ id: string; size: number; file_link: string }> };
      };
      expect(finished.data.count).toBe(1);
      expect(finished.data.items[0]?.size).toBeGreaterThan(0);
      const video = await fetch(finished.data.items[0]?.file_link as string, {
        headers: { 'bonnie-api-key': platform.apiKey },
      });
      expect(video.status).toBe(200);
      expect(video.headers.get('content-type')).toMatch(/^video\//);
      expect((await video.arrayBuffer()).byteLength).toBeGreaterThan(500);
      const har = (await (
        await api('GET', `/v1/sessions/${session.id}/recordings/primary/fetch?artifact=har`)
      ).json()) as { log: { version: string; entries: Array<{ request: { url: string } }> } };
      expect(har.log.version).toBe('1.2');
      expect(har.log.entries.some((entry) => entry.request.url.startsWith(siteUrl))).toBe(true);
      const consoleLog = await (
        await api('GET', `/v1/sessions/${session.id}/recordings/primary/fetch?artifact=console`)
      ).text();
      expect(consoleLog).toContain('button clicked');
      expect((await api('DELETE', `/v1/sessions/${session.id}/recordings/primary`)).status).toBe(200);
      expect(
        ((await (await api('GET', `/v1/sessions/${session.id}/recordings`)).json()) as { data: { count: number } }).data.count,
      ).toBe(0);
    },
    180_000,
  );

  it(
    'ends an idle session on its own, but not while a client is connected',
    async () => {
      const session = await createSession({
        session: { recording: { active: false }, timeout: { idle_timeout: 0.03 } },
        browser: { headless: { active: true } },
      });
      const pid = platform.engine.get(session.id)?.driverSession?.pid as number;
      const client = await openSocket(session.cdp_url);
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect((await sessionStatus(session.id)).status).toBe('ready');
      client.socket.close();

      await waitFor(async () => (await sessionStatus(session.id)).status === 'terminated', 20_000, 'the idle timeout');
      expect((await sessionStatus(session.id)).end_reason).toBe('idle_timeout');
      expect(isProcessAlive(pid)).toBe(false);
      expect(platform.engine.get(session.id)).toBeUndefined();
    },
    90_000,
  );

  it(
    'creates a session asynchronously and fetches a page as Markdown without a session',
    async () => {
      const accepted = (await (
        await api('POST', '/v1/sessions/async', { browser: { headless: { active: true } }, session: { recording: { active: false } } })
      ).json()) as { data: { request_id: string; status: string } };
      expect(accepted.data.status).toBe('pending');
      const ready = await waitFor(
        async () => {
          const status = (await (
            await api('GET', `/v1/sessions/async/${accepted.data.request_id}/status`)
          ).json()) as { data: { status: string; session?: { session_id: string; cdp_url?: string } } };
          return status.data.status === 'ready' ? status.data : null;
        },
        30_000,
        'the async session',
      );
      expect(ready.session?.cdp_url).toContain('/cdp?sessionId=');

      const markdown = await api('POST', '/v1/tools/fetch/webpage', { url: siteUrl, format: 'markdown' });
      expect(markdown.status).toBe(200);
      expect(markdown.headers.get('content-type')).toContain('text/markdown');
      const text = await markdown.text();
      expect(text).toContain('# Hello Bonnie');
      expect(text).toContain(`[link](${siteUrl}/storage)`);
      expect(text).not.toContain('window.clicks');

      const html = await api('POST', `/v1/tools/fetch/webpage?sessionId=${ready.session?.session_id}`, { url: siteUrl });
      expect(html.headers.get('content-type')).toContain('text/html');
      expect(await html.text()).toContain('<h1>Hello Bonnie</h1>');

      const shot = await api('POST', '/v1/tools/screenshot', { url: siteUrl, width: 640, height: 480 });
      expect(shot.headers.get('content-type')).toBe('image/png');
      const image = Buffer.from(await shot.arrayBuffer());
      expect(image.readUInt32BE(16)).toBe(640);
      expect(image.readUInt32BE(20)).toBe(480);

      const all = await api('DELETE', '/v1/sessions/all');
      expect(all.status).toBe(200);
      const remaining = (await (await api('GET', '/v1/sessions/all/status')).json()) as { data: { count: number } };
      expect(remaining.data.count).toBe(0);
    },
    120_000,
  );

  it(
    'keeps cookies and localStorage in a profile across sessions and locks the profile while in use',
    async () => {
      const write = async (cdpUrl: string, key: string): Promise<void> => {
        const browser = await chromium.connectOverCDP(cdpUrl);
        try {
          // Only the default context is backed by the profile on disk.
          const context = browser.contexts()[0];
          if (!context) throw new Error('no default context');
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(`${siteUrl}/storage`);
          await page.evaluate((name) => {
            localStorage.setItem(name, 'kept');
            document.cookie = `${name}=kept; max-age=86400; path=/`;
          }, key);
        } finally {
          await browser.close();
        }
      };
      const read = async (cdpUrl: string): Promise<{ storage: Record<string, string>; cookie: string }> => {
        const browser = await chromium.connectOverCDP(cdpUrl);
        try {
          const context = browser.contexts()[0];
          if (!context) throw new Error('no default context');
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(`${siteUrl}/storage`);
          return await page.evaluate(() => ({ storage: { ...localStorage } as Record<string, string>, cookie: document.cookie }));
        } finally {
          await browser.close();
        }
      };
      const headless = { headless: { active: true } };
      const quiet = { recording: { active: false } };

      // A profile that does not exist cannot be used read-only.
      expect((await api('POST', '/v1/sessions', { session: quiet, browser: { ...headless, profile: { name: 'e2e-profile' } } })).status).toBe(404);

      // 1. Create the profile from a running session.
      const first = await createSession({ session: quiet, browser: headless });
      await write(first.cdp_url, 'first');
      const created = await api('POST', '/v1/profiles', {
        name: 'e2e-profile',
        description: 'made by the test',
        source: 'session',
        session_id: first.id,
      });
      expect(await created.json()).toEqual({ data: { status: 'success' } });
      expect((await api('POST', '/v1/profiles', { name: 'e2e-profile', session_id: first.id })).status).toBe(409);
      const pending = (await (await api('GET', '/v1/profiles/e2e-profile')).json()) as { data: { status: string } };
      expect(pending.data.status).toBe('pending');
      // While the source session runs, the profile is locked.
      const locked = await api('POST', '/v1/sessions', {
        session: quiet,
        browser: { ...headless, profile: { name: 'e2e-profile' } },
      });
      expect(locked.status).toBe(409);
      expect((await api('DELETE', '/v1/profiles/e2e-profile')).status).toBe(409);
      expect((await api('DELETE', `/v1/sessions/${first.id}`)).status).toBe(200);
      const stored = (await (await api('GET', '/v1/profiles/e2e-profile')).json()) as {
        data: { status: string; session_id: string; description: string };
      };
      expect(stored.data).toMatchObject({ status: 'ready', session_id: first.id, description: 'made by the test' });

      // 2. A second session restores it, adds more state and persists on exit.
      const second = await createSession({
        session: quiet,
        browser: { ...headless, profile: { name: 'e2e-profile', persist: true } },
      });
      const restored = await read(second.cdp_url);
      expect(restored.storage['first']).toBe('kept');
      expect(restored.cookie).toContain('first=kept');
      await write(second.cdp_url, 'second');
      const concurrent = await api('POST', '/v1/sessions', {
        session: quiet,
        browser: { ...headless, profile: { name: 'e2e-profile' } },
      });
      expect(concurrent.status).toBe(409);
      expect(((await concurrent.json()) as { error: { code: number } }).error.code).toBe(409);
      expect((await api('DELETE', `/v1/sessions/${second.id}`)).status).toBe(200);

      // 3. A third session sees both, and without `persist` leaves the profile untouched.
      const third = await createSession({ session: quiet, browser: { ...headless, profile: { name: 'e2e-profile' } } });
      const final = await read(third.cdp_url);
      expect(final.storage).toMatchObject({ first: 'kept', second: 'kept' });
      expect(final.cookie).toContain('first=kept');
      expect(final.cookie).toContain('second=kept');
      expect((await api('DELETE', `/v1/sessions/${third.id}`)).status).toBe(200);

      const list = (await (await api('GET', '/v1/profiles')).json()) as { data: { count: number; items: Array<{ name: string }> } };
      expect(list.data.items.map((item) => item.name)).toEqual(['e2e-profile']);
      expect((await api('DELETE', '/v1/profiles/e2e-profile')).status).toBe(200);
      expect((await api('GET', '/v1/profiles/e2e-profile')).status).toBe(404);
    },
    180_000,
  );

  it(
    'serves several protocol clients at once over one debugging pipe, without opening a port',
    async () => {
      const session = await createSession({
        session: { recording: { active: false } },
        browser: { headless: { active: true } },
      });
      const live = platform.engine.get(session.id);

      // --- The browser has no debugging port: nothing listens, nothing is advertised on disk.
      expect(existsSync(path.join(live?.userDataDir as string, 'DevToolsActivePort'))).toBe(false);
      if (process.platform === 'win32') {
        const script =
          `$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -notlike 'powershell*' -and $_.CommandLine -like '*${session.id}*' }); ` +
          '$ids = @($procs | ForEach-Object { [int]$_.ProcessId }); ' +
          '$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains [int]$_.OwningProcess } | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }); ' +
          '@{ commandLines = @($procs | ForEach-Object { $_.CommandLine }); listeners = $listeners } | ConvertTo-Json -Compress';
        const snapshot = JSON.parse(
          execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
            encoding: 'utf8',
            windowsHide: true,
          }),
        ) as { commandLines?: string[] | string; listeners?: string[] | string };
        const commandLines = [snapshot.commandLines ?? []].flat();
        expect(commandLines.some((line) => line.includes('--remote-debugging-pipe'))).toBe(true);
        expect(commandLines.some((line) => /remote-debugging-(port|address)/i.test(line))).toBe(false);
        expect([snapshot.listeners ?? []].flat()).toEqual([]);
      }

      // --- Two automation clients on the same session, each with its own context and page.
      const endpoint = `${platform.url}/cdp/${session.id}`;
      const withKey = { headers: { 'bonnie-api-key': platform.apiKey } };
      const [first, second] = await Promise.all([chromium.connectOverCDP(endpoint, withKey), chromium.connectOverCDP(endpoint, withKey)]);
      try {
        expect(platform.gateway.connectionCount(session.id)).toBe(2);
        const [pageOne, pageTwo] = await Promise.all(
          [first, second].map(async (browser) => (await browser.newContext()).newPage()),
        );
        await Promise.all([pageOne?.goto(siteUrl), pageTwo?.goto(`${siteUrl}/storage`)]);
        expect(await pageOne?.title()).toBe('Bonnie test page');
        expect(await pageTwo?.title()).toBe('Storage');
        const [sumOne, sumTwo] = await Promise.all([pageOne?.evaluate(() => 1 + 1), pageTwo?.evaluate(() => 2 + 2)]);
        expect([sumOne, sumTwo]).toEqual([2, 4]);

        // --- Discovery lists the pages with gateway addresses, and a page address is a working endpoint.
        const version = (await (
          await fetch(`${platform.url}/cdp/${session.id}/json/version`, withKey)
        ).json()) as Record<string, string>;
        expect(version['Browser']).toMatch(/\/\d+/);
        expect(version['webSocketDebuggerUrl']).toContain(`${platform.wsUrl}/cdp/${session.id}/devtools/browser/`);
        const list = (await (
          await fetch(`${platform.url}/cdp/${session.id}/json/list`, withKey)
        ).json()) as Array<{ id: string; type: string; url: string; webSocketDebuggerUrl: string }>;
        const target = list.find((entry) => entry.type === 'page' && entry.url === `${siteUrl}/`);
        expect(target?.webSocketDebuggerUrl).toContain(`${platform.wsUrl}/cdp/${session.id}/devtools/page/${target?.id}`);
        const pageSocket = await openSocket(target?.webSocketDebuggerUrl as string);
        expect(platform.gateway.connectionCount(session.id)).toBe(3);
        pageSocket.socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.title' } }));
        const answer = await waitFor(
          () =>
            pageSocket.messages
              .map((message) => JSON.parse(String(message)) as { id?: number; sessionId?: string; result?: { result: { value: string } } })
              .find((message) => message.id === 1),
          5000,
          'the page-level reply',
        );
        expect(answer.result?.result.value).toBe('Bonnie test page');
        expect(answer.sessionId).toBeUndefined();
        pageSocket.socket.close();

        // --- One client leaving does not disturb the other, the platform's own connection or the browser.
        await first.close();
        await waitFor(() => platform.gateway.connectionCount(session.id) === 1, 5000, 'the first client to leave');
        expect(await pageTwo?.evaluate(() => document.title)).toBe('Storage');
        expect((await api('GET', `/v1/sessions/${session.id}/screenshot`)).status).toBe(200);
        expect((await sessionStatus(session.id)).status).toBe('ready');
      } finally {
        await first.close().catch(() => undefined);
        await second.close().catch(() => undefined);
      }
      expect((await api('DELETE', `/v1/sessions/${session.id}`)).status).toBe(200);
    },
    180_000,
  );

  it(
    'keeps a protocol client inside the session: files from its upload directory only, downloads into its own directory, web addresses only',
    async () => {
      const session = await createSession({ browser: { headless: { active: true } }, session: { recording: { active: false } } });
      // Everything the gateway hands to the browser on behalf of this client is recorded.
      const toBrowser: string[] = [];
      const live = platform.engine.get(session.id);
      const driverSession = live?.driverSession;
      if (!live || !driverSession) throw new Error('The session is not running.');
      const connect = driverSession.connect.bind(driverSession);
      driverSession.connect = async (target?: string) => {
        const transport = await connect(target);
        const send = transport.send.bind(transport);
        transport.send = (message: string) => {
          toBrowser.push(message);
          send(message);
        };
        return transport;
      };
      const browser = await chromium.connectOverCDP(session.cdp_url);
      try {
        const context = browser.contexts()[0] ?? (await browser.newContext());
        const page = context.pages()[0] ?? (await context.newPage());
        await page.goto(siteUrl);
        await page.setContent('<input type="file" id="f">');
        const cdp = await context.newCDPSession(page);
        const { root } = (await cdp.send('DOM.getDocument', { depth: 0 })) as { root: { nodeId: number } };
        const { nodeId } = (await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#f' })) as { nodeId: number };
        const picked = (): Promise<string> =>
          page.evaluate(async () => {
            const file = (document.getElementById('f') as HTMLInputElement).files?.[0];
            return file ? `${file.name}:${await file.text()}` : '';
          });

        // A file uploaded to the session is attached by the path the upload returned.
        const form = new FormData();
        form.append('file', new Blob(['hello from the upload']), 'hello.txt');
        const uploaded = (await (
          await fetch(`${platform.url}/v1/sessions/${session.id}/uploads`, { method: 'POST', headers: { 'bonnie-api-key': platform.apiKey }, body: form })
        ).json()) as { data: { file_path: string } };
        expect(uploaded.data.file_path).toBe('uploads/hello.txt');
        await cdp.send('DOM.setFileInputFiles', { nodeId, files: [uploaded.data.file_path] });
        expect(await picked()).toBe('hello.txt:hello from the upload');

        // A file that is not in the session's directories is refused and the input keeps what it had.
        const outside = path.join(dataDir, 'api-key');
        expect(existsSync(outside)).toBe(true);
        for (const files of [[outside], [`uploads/../../../api-key`], [uploaded.data.file_path, outside]]) {
          await expect(cdp.send('DOM.setFileInputFiles', { nodeId, files })).rejects.toThrow(/upload directory/);
        }
        expect(await picked()).toBe('hello.txt:hello from the upload');
        // File contents sent through the protocol itself keep working: a client library that
        // reads a file where the client runs and sends its bytes names no path of the host.
        await page.locator('#f').setInputFiles({ name: 'inline.txt', mimeType: 'text/plain', buffer: Buffer.from('inline') });
        expect(await picked()).toBe('inline.txt:inline');
        const clientFile = path.join(dataDir, 'client-side.txt');
        writeFileSync(clientFile, 'read by the client');
        await page.locator('#f').setInputFiles(clientFile);
        expect(await picked()).toBe('client-side.txt:read by the client');
        // The only file paths the browser was ever given are those of the session's upload.
        const attached = toBrowser
          .map((message) => JSON.parse(message) as { method?: string; params?: { files?: string[] } })
          .filter((message) => message.method === 'DOM.setFileInputFiles');
        expect(attached).toHaveLength(1);
        expect(attached[0]?.params?.files).toEqual([realpathSync.native(path.join(live.workDir, 'uploads', 'hello.txt'))]);
        expect(toBrowser.some((message) => message.includes('api-key'))).toBe(false);

        // Only web addresses can be opened, in this page or a new one.
        for (const url of ['file:///C:/Windows/win.ini', 'file:///etc/hosts', 'chrome://version', 'about:version', 'view-source:https://example.com/']) {
          await expect(cdp.send('Page.navigate', { url }), url).rejects.toThrow(/cannot be opened|invalid URL/);
          await expect(page.goto(url), url).rejects.toThrow();
        }
        const browserSession = await browser.newBrowserCDPSession();
        await expect(browserSession.send('Target.createTarget', { url: 'file:///C:/Windows/win.ini' })).rejects.toThrow(/cannot be opened/);
        await expect(browserSession.send('Target.exposeDevToolsProtocol', { targetId: 'x' })).rejects.toThrow(/not available through the gateway/);
        expect(page.url()).not.toMatch(/^(file|chrome):/);
        await page.goto(`${siteUrl}/storage`);
        expect(await page.title()).toBe('Storage');

        // Whatever directory a client names for downloads, they land in the session's own.
        const elsewhere = path.join(dataDir, 'elsewhere');
        await browserSession.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: elsewhere, eventsEnabled: true });
        await page.setContent('<a id="d" download="note.txt" href="data:text/plain,downloaded">get</a>');
        await page.evaluate(() => (document.getElementById('d') as HTMLAnchorElement).click());
        const own = path.join(platform.store.paths.downloads, session.id);
        await waitFor(() => existsSync(own) && readdirSync(own).length > 0, 10_000, 'the download in the session directory');
        expect(existsSync(elsewhere)).toBe(false);
        // Asking for the browser's default behaviour does not undo that.
        await browserSession.send('Browser.setDownloadBehavior', { behavior: 'default' });
        const behaviours = toBrowser
          .map((message) => JSON.parse(message) as { method?: string; params?: { behavior?: string; downloadPath?: string } })
          .filter((message) => message.method === 'Browser.setDownloadBehavior');
        expect(behaviours.at(-1)?.params).toMatchObject({ behavior: 'allow', downloadPath: own });
        expect(behaviours.every((message) => message.params?.behavior === 'deny' || message.params?.downloadPath === own)).toBe(true);

        // Commands about the host rather than the session are refused, and the client carries on.
        for (const method of ['SystemInfo.getInfo', 'SystemInfo.getProcessInfo', 'Browser.getBrowserCommandLine', 'Tethering.bind', 'Cast.enable', 'PWA.launch']) {
          await expect((browserSession as unknown as { send(name: string, params?: object): Promise<unknown> }).send(method, {}), method).rejects.toThrow(
            /not available through the gateway/,
          );
        }
        expect(((await browserSession.send('Browser.getVersion')) as { product: string }).product).toBeTruthy();

        // A page that ends up on a local file by a way no check saw is closed.
        const listed = async (): Promise<Array<{ type: string; url: string }>> =>
          ((await live.controller.client.send('Target.getTargets')) as { targetInfos: Array<{ type: string; url: string }> }).targetInfos;
        const local = pathToFileURL(clientFile).href;
        await live.controller.client.send('Target.createTarget', { url: local });
        await live.controller.client.send('Target.createTarget', { url: 'chrome://version/' });
        await waitFor(async () => !(await listed()).some((target) => target.type === 'page' && /^(file|chrome):/.test(target.url)), 10_000, 'the pages to be closed');
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect((await listed()).filter((target) => target.type === 'page' && /^(file|chrome):/.test(target.url))).toEqual([]);
        // The session and its client are unaffected.
        expect(await page.evaluate(() => 1 + 1)).toBe(2);
        expect(platform.engine.get(session.id)?.phase).toBe('ready');
      } finally {
        await browser.close();
        await api('DELETE', `/v1/sessions/${session.id}`);
      }
    },
    120_000,
  );

  it(
    'keeps an extension of the session on the web: its manifest asks for no local files and a local page it opens is closed',
    async (test) => {
      const local = pathToFileURL(path.join(dataDir, 'api-key')).href;
      const worker = `
        const open = () => {
          chrome.tabs.create({ url: ${JSON.stringify(`${siteUrl}/storage`)} });
          chrome.tabs.create({ url: ${JSON.stringify(local)} });
        };
        chrome.runtime.onInstalled.addListener(open);
        chrome.runtime.onStartup.addListener(open);
      `;
      const manifest = {
        manifest_version: 3,
        name: 'Opener',
        version: '1.0.1',
        permissions: ['tabs'],
        host_permissions: ['<all_urls>', 'file:///*'],
        background: { service_worker: 'worker.js' },
        content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'] }],
      };
      const form = new FormData();
      form.append('name', 'opener');
      form.append(
        'file',
        new Blob([
          createZip([
            { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
            { name: 'worker.js', data: Buffer.from(worker) },
            { name: 'content.js', data: Buffer.from('document.documentElement.dataset.opener = "1";') },
          ]),
        ]),
        'opener.zip',
      );
      const uploaded = (await (
        await fetch(`${platform.url}/v1/extensions`, { method: 'POST', headers: { 'bonnie-api-key': platform.apiKey }, body: form })
      ).json()) as { data: { id: string; manifest: Record<string, unknown> } };
      expect(uploaded.data.manifest['host_permissions']).toEqual(['*://*/*']);
      const onDisk = readFileSync(path.join(platform.resources.extensions.dir(uploaded.data.id), 'manifest.json'), 'utf8');
      expect(onDisk).not.toMatch(/file:|all_urls/);

      // Branded Chrome builds ignore the switch that loads extensions; Edge honours it, so it is preferred here.
      const edge = [process.env['PROGRAMFILES(X86)'], process.env['PROGRAMFILES']]
        .filter((root): root is string => Boolean(root))
        .map((root) => path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
        .find((candidate) => existsSync(candidate));
      if (edge) platform.engine.registerDriver('extension-capable', new ChromiumProcDriver({ executablePath: edge }));
      const live = await platform.engine.create(
        { browser: { headless: { active: true }, extensions: [uploaded.data.id] }, session: { recording: { active: false } } },
        edge ? { driver: 'extension-capable' } : {},
      );
      const session = { id: live.id };
      try {
        const listed = async (): Promise<Array<{ type: string; url: string }>> =>
          ((await live.controller.client.send('Target.getTargets')) as { targetInfos: Array<{ type: string; url: string }> }).targetInfos;
        // Where the extension was not loaded there is nothing to observe.
        const loaded = await waitFor(async () => (await listed()).some((target) => target.url === `${siteUrl}/storage`), 8000, 'the extension to open its page').catch(() => false);
        if (!loaded) return test.skip();
        const localPages = async (): Promise<string[]> => (await listed()).filter((target) => target.type === 'page' && target.url.startsWith('file:')).map((target) => target.url);
        await waitFor(async () => (await localPages()).length === 0, 10_000, 'the local page to be closed');
        for (let round = 0; round < 10; round += 1) {
          expect(await localPages()).toEqual([]);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        // The page the extension opened on the web is still there.
        expect((await listed()).some((target) => target.url === `${siteUrl}/storage`)).toBe(true);

        // Once more with the extension asked directly, watching what happens to the page it opens.
        const client = live.controller.client;
        const seenLocal = new Set<string>();
        const gone = new Set<string>();
        const stop = client.onEvent((event) => {
          if (event.sessionId) return;
          const info = event.params['targetInfo'] as { targetId?: string; type?: string; url?: string } | undefined;
          if (info?.type === 'page' && info.url?.startsWith('file:') && info.targetId) seenLocal.add(info.targetId);
          if (event.method === 'Target.targetDestroyed') gone.add(String(event.params['targetId']));
        });
        try {
          const background = (await listed()).find((target) => target.type === 'service_worker' && target.url.endsWith('/worker.js')) as
            | { targetId: string }
            | undefined;
          if (!background) throw new Error('The extension has no running worker.');
          const { sessionId } = await client.send<{ sessionId: string }>('Target.attachToTarget', { targetId: background.targetId, flatten: true });
          const opened = await client.send<{ result: { value?: unknown }; exceptionDetails?: unknown }>(
            'Runtime.evaluate',
            { expression: `chrome.tabs.create({ url: ${JSON.stringify(local)} }).then((tab) => tab.id)`, awaitPromise: true, returnByValue: true },
            sessionId,
          );
          expect(opened.exceptionDetails).toBeUndefined();
          expect(typeof opened.result.value).toBe('number');
          // The browser did open it, and it did not stay.
          await waitFor(() => seenLocal.size > 0 && [...seenLocal].every((id) => gone.has(id)), 10_000, 'the local page to be opened and closed');
          expect(await localPages()).toEqual([]);
          // The extension cannot read a local file either: its manifest asks for web addresses only.
          const read = await client.send<{ result: { value?: unknown } }>(
            'Runtime.evaluate',
            { expression: `fetch(${JSON.stringify(local)}).then((r) => r.text(), (e) => 'refused: ' + e.message)`, awaitPromise: true, returnByValue: true },
            sessionId,
          );
          expect(String(read.result.value)).toMatch(/^refused: /);
        } finally {
          stop();
        }
      } finally {
        await api('DELETE', `/v1/sessions/${session.id}`);
        await api('DELETE', `/v1/extensions/${uploaded.data.id}`);
      }
    },
    120_000,
  );

  it('leaves no browser process behind', async () => {
    expect(platform.engine.list()).toHaveLength(0);
    expect(processesMatching(path.basename(dataDir))).toEqual([]);
  }, 60_000);
});
