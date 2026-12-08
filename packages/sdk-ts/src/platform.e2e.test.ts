import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPlatform, resolveChromiumExecutable, type Platform } from '@bonnie/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthenticationError, Bonnie, ConcurrencyLimitError, NotFoundError, RateLimitError } from './index.js';

/**
 * The client against a real platform and a real Chrome or Edge, all on
 * loopback. Skipped when no browser is installed.
 */

const browserFound = (() => {
  try {
    return resolveChromiumExecutable() !== null;
  } catch {
    return false;
  }
})();

const HEADLESS = { browser: { headless: { active: true } }, session: { recording: { active: false } } };

describe.skipIf(!browserFound)('client against the platform', () => {
  let dataDir: string;
  let platform: Platform;
  let bonnie: Bonnie;
  let pages: http.Server;
  let pageUrl: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-sdk-'));
    platform = createPlatform({ dataDir, port: 0, maxConcurrentSessions: 2 });
    await platform.start();
    bonnie = new Bonnie({ apiKey: platform.apiKey, baseURL: platform.url });
    pages = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><html><head><title>SDK page</title></head><body><h1>Hello from the SDK test</h1></body></html>');
    });
    await new Promise<void>((resolve) => pages.listen(0, '127.0.0.1', resolve));
    pageUrl = `http://127.0.0.1:${(pages.address() as AddressInfo).port}/`;
  }, 60_000);

  afterAll(async () => {
    await platform?.stop();
    await new Promise((resolve) => pages?.close(resolve));
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 60_000);

  it('answers the health probe and serves the OpenAPI document', async () => {
    expect((await bonnie.health()).status).toBe('ok');
    const document = await bonnie.openapi();
    expect(Object.keys(document['paths'] as object)).toContain('/v1/sessions');
  });

  it('creates, lists, inspects, drives and ends a session', async () => {
    const session = await bonnie.sessions.create({ ...HEADLESS, session: { ...HEADLESS.session, tags: ['sdk'] } });
    try {
      expect(session.id).toBeTruthy();
      expect(session.cdp_url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\?/);
      expect(session.live_view_url).toContain(`/live/${session.id}?token=`);

      const active = await bonnie.sessions.listActive();
      expect(active.items.map((item) => item.session_id)).toContain(session.id);
      const page = await bonnie.sessions.list({ limit: 50, sort_order: 'desc' });
      expect(page.sessions.map((item) => item.id)).toContain(session.id);

      const detail = await bonnie.sessions.retrieve(session.id);
      expect(detail.status).toBe('ready');
      expect(detail.tags).toEqual(['sdk']);

      expect(await bonnie.sessions.tags.get(session.id)).toEqual(['sdk']);
      await bonnie.sessions.tags.set(session.id, ['a', 'b']);
      expect(await bonnie.sessions.tags.get(session.id)).toEqual(['a', 'b']);
      await bonnie.sessions.tags.clear(session.id);
      expect(await bonnie.sessions.tags.get(session.id)).toEqual([]);

      await bonnie.sessions.goto(session.id, pageUrl);
      // The page list catches up a moment after the navigation finishes.
      await expect
        .poll(async () => (await bonnie.sessions.pages(session.id)).items[0]?.url, { timeout: 10_000 })
        .toBe(pageUrl);

      const shot = await bonnie.sessions.screenshot(session.id);
      expect(shot.contentType).toBe('image/png');
      expect([...shot.data.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);

      await bonnie.sessions.clipboard.set(session.id, 'copied text');
      expect(await bonnie.sessions.clipboard.get(session.id)).toBe('copied text');

      const minted = await bonnie.sessions.tokens.create(session.id, { scopes: ['cdp'], expires_in: 60 });
      expect(minted.cdp_url).toContain('token=');
      const tokens = await bonnie.sessions.tokens.list(session.id);
      expect(tokens.some((token) => token.id === minted.tokens[0]?.id)).toBe(true);
      await bonnie.sessions.tokens.revoke(session.id, minted.tokens[0]?.id ?? '');

      const markdown = await bonnie.tools.fetchWebpage({ sessionId: session.id, format: 'markdown' });
      expect(markdown).toContain('Hello from the SDK test');
    } finally {
      expect((await bonnie.sessions.delete(session.id)).status).toBe('success');
    }
    const ended = await bonnie.sessions.retrieve(session.id);
    expect(ended.status).toBe('terminated');
    expect((await bonnie.sessions.listActive()).items.map((item) => item.session_id)).not.toContain(session.id);
  }, 90_000);

  it('creates a session asynchronously and waits for it', async () => {
    const request = await bonnie.sessions.createAsync(HEADLESS);
    expect(request.status).toBe('pending');
    const ready = await bonnie.sessions.waitUntilReady(request.request_id, { pollInterval: 100 });
    expect(ready.session?.cdp_url).toBeTruthy();
    await bonnie.sessions.delete(ready.session?.session_id ?? '');
  }, 90_000);

  it('rejects a wrong API key with a typed 401', async () => {
    const stranger = new Bonnie({ apiKey: 'not-the-key', baseURL: platform.url });
    const error = await stranger.sessions.listActive().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect((error as AuthenticationError).status).toBe(401);
    expect((error as AuthenticationError).code).toBe(401);
    await expect(new Bonnie({ apiKey: '', baseURL: platform.url }).profiles.list()).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('raises NotFoundError for an unknown session', async () => {
    await expect(bonnie.sessions.retrieve('00000000-0000-0000-0000-000000000000')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('reports the concurrency limit as a 429 without Retry-After', async () => {
    const first = await bonnie.sessions.create(HEADLESS);
    const second = await bonnie.sessions.create(HEADLESS);
    try {
      const error = await bonnie.sessions.create(HEADLESS).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConcurrencyLimitError);
      expect(error).not.toBeInstanceOf(RateLimitError);
    } finally {
      const ended = await bonnie.sessions.deleteAll();
      expect(ended.status).toBe('success');
      void first;
      void second;
    }
  }, 120_000);
});

// No session is created here, so this one runs without a browser too.
describe('rate limiting on the platform', () => {
  it('reports the request rate limit as a 429 with Retry-After', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'bonnie-sdk-rate-'));
    const platform = createPlatform({ dataDir, port: 0, rateLimit: { requestsPerMinute: 2 } });
    await platform.start();
    try {
      const bonnie = new Bonnie({ apiKey: platform.apiKey, baseURL: platform.url, maxRetries: 0 });
      await bonnie.profiles.list();
      await bonnie.profiles.list();
      const error = await bonnie.profiles.list().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).retryAfter).toBeGreaterThan(0);
      expect((error as RateLimitError).retryAfter).toBeLessThanOrEqual(60);
    } finally {
      await platform.stop();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);
});
