import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromiumProcDriver } from '../engine/chromium-proc.js';
import type { BrowserController } from '../engine/controller.js';
import { createPlatform, type Platform } from '../platform.js';
import { waitFor } from '../testing/harness.js';
import { verifyRequestSignature } from './web-bot-auth.js';
import { readZip } from './zip.js';

/**
 * The per-session resources against a real Chrome or Edge installation. Every
 * request stays on loopback: pages come from a server started here, and the
 * proxy test uses a proxy started here that answers by itself.
 */

const executable = (() => {
  try {
    return new ChromiumProcDriver().executable();
  } catch {
    return null;
  }
})();

const FORM_PAGE = '<!doctype html><html><head><title>Form</title></head><body><input type="file" id="attachment"></body></html>';

describe.skipIf(!executable)('session resources (real browser)', () => {
  let platform: Platform;
  let site: http.Server;
  let proxy: http.Server;
  let siteUrl: string;
  let proxyPort: number;
  let dataDir: string;
  const seen: http.IncomingHttpHeaders[] = [];
  const proxyAuthorizations: Array<string | undefined> = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-res-e2e-'));
    site = http.createServer((request, response) => {
      const route = (request.url ?? '/').split('?')[0];
      if (route === '/signed') seen.push(request.headers);
      if (route === '/report.csv') {
        response.setHeader('content-type', 'text/csv');
        response.setHeader('content-disposition', 'attachment; filename="report.csv"');
        response.end('name,total\nbonnie,3\n');
        return;
      }
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(FORM_PAGE);
    });
    // A forward proxy that wants credentials and then answers every request itself.
    proxy = http.createServer((request, response) => {
      const authorization = request.headers['proxy-authorization'];
      proxyAuthorizations.push(authorization);
      if (authorization !== `Basic ${Buffer.from('agent:proxy-pass').toString('base64')}`) {
        response.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' });
        response.end();
        return;
      }
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end('<!doctype html><html><head><title>Through the proxy</title></head><body>ok</body></html>');
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    proxyPort = (proxy.address() as AddressInfo).port;
    platform = createPlatform({ dataDir, port: 0 });
    await platform.start();
  }, 60_000);

  afterAll(async () => {
    await platform?.stop();
    await new Promise<void>((resolve) => site?.close(() => resolve()));
    await new Promise<void>((resolve) => proxy?.close(() => resolve()));
    if (dataDir) rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  const start = async (config: Record<string, unknown>): Promise<{ id: string; controller: BrowserController }> => {
    const session = await platform.engine.create({ ...config, browser: { headless: { active: true }, ...(config['browser'] as object) } });
    return { id: session.id, controller: session.controller as BrowserController };
  };

  it(
    'signs requests so that the published key verifies them',
    async () => {
      const { id, controller } = await start({ browser: { web_bot_auth: { active: true } } });
      try {
        await controller.navigate(controller.requireActivePage(), `${siteUrl}/signed`);
        const headers = await waitFor(() => seen[0], 10_000, 'a signed request');
        expect(headers['signature-agent']).toBe(`"${platform.url}"`);
        const directory = (await (await fetch(`${platform.url}/.well-known/http-message-signatures-directory`)).json()) as {
          keys: Parameters<typeof verifyRequestSignature>[0]['keys'];
        };
        expect(verifyRequestSignature({ url: `${siteUrl}/signed`, headers, keys: directory.keys })).toBe(true);
        expect(verifyRequestSignature({ url: 'http://127.0.0.1:1/signed', headers, keys: directory.keys })).toBe(false);
      } finally {
        await platform.engine.terminate(id);
      }
    },
    60_000,
  );

  it(
    'attaches an uploaded file to a file input and collects a download',
    async () => {
      const { id, controller } = await start({});
      try {
        const page = controller.requireActivePage();
        await controller.navigate(page, `${siteUrl}/form`);

        const form = new FormData();
        form.set('selector', '#attachment');
        form.set('file', new Blob(['curriculum']), 'cv.txt');
        const uploaded = await fetch(`${platform.url}/v1/sessions/${id}/uploads`, {
          method: 'POST',
          headers: { 'bonnie-api-key': platform.apiKey },
          body: form,
        });
        expect(uploaded.status, await uploaded.clone().text()).toBe(200);
        const attached = await controller.evaluate<string>(
          page,
          `(async () => { const file = document.getElementById('attachment').files[0]; return file.name + ':' + await file.text(); })()`,
          { awaitPromise: true },
        );
        expect(attached).toBe('cv.txt:curriculum');

        await controller.evaluate(
          page,
          `(() => { const link = document.createElement('a'); link.href = '/report.csv'; link.download = ''; document.body.appendChild(link); link.click(); })()`,
          { userGesture: true },
        );
        const archive = await waitFor(
          async () => {
            const response = await fetch(`${platform.url}/v1/sessions/${id}/downloads`, { headers: { 'bonnie-api-key': platform.apiKey } });
            return response.headers.get('x-file-count') === '1' ? Buffer.from(await response.arrayBuffer()) : null;
          },
          15_000,
          'the download',
        );
        const entries = readZip(archive);
        expect(entries.map((entry) => entry.name)).toEqual(['report.csv']);
        expect(entries[0]?.read().toString()).toBe('name,total\nbonnie,3\n');
      } finally {
        await platform.engine.terminate(id);
      }
    },
    60_000,
  );

  it(
    'authenticates against the proxy of the session',
    async () => {
      const { id, controller } = await start({
        session: { proxy: { type: 'custom', server: `http://127.0.0.1:${proxyPort}`, username: 'agent', password: 'proxy-pass' } },
        // Keeps the test on loopback: nothing but the page itself is requested.
        browser: { adblock: { active: false } },
      });
      try {
        const page = controller.requireActivePage();
        await controller.navigate(page, 'http://bonnie-proxy.test/');
        expect(await controller.evaluate<string>(page, 'document.title')).toBe('Through the proxy');
        expect(proxyAuthorizations.some((value) => value === undefined)).toBe(true);
        expect(proxyAuthorizations.at(-1)).toMatch(/^Basic /);
      } finally {
        await platform.engine.terminate(id);
      }
    },
    60_000,
  );
});
