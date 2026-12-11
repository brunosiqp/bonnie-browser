import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { CdpTransport, DriverSession } from '../engine/driver.js';
import type { ManagedSession } from '../engine/engine.js';
import type { Platform } from '../platform.js';
import { AUTH, HOST, createHarness, waitFor, type FakeDriver } from '../testing/harness.js';
import {
  CdpGateway,
  DISCOVERY_TOKEN_REUSE_MARGIN_SECONDS,
  DISCOVERY_TOKEN_TTL_SECONDS,
  MAX_CLIENT_BACKLOG_BYTES,
  MAX_GATEWAY_MESSAGE_BYTES,
  type GatewayLimits,
} from './gateway.js';

const harness = createHarness();
afterEach(() => harness.closeAll());
afterAll(() => harness.cleanup());

/** A client socket driven by the test: what it "sends" is emitted, what it receives is recorded. */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  /** Bytes the client has not read yet. */
  bufferedAmount = 0;
  /** When false, nothing sent is ever read: it all stays buffered. */
  reading = true;
  readonly received: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  terminated = false;

  send(data: string): void {
    this.received.push(data);
    if (!this.reading) this.bufferedAmount += Buffer.byteLength(data);
  }
  close(code?: number, reason?: string): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.closedWith = { code, reason };
    this.emit('close');
  }
  terminate(): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.terminated = true;
    this.emit('close');
  }
  /** The client sends a message. */
  say(message: unknown): void {
    this.emit('message', typeof message === 'string' || Buffer.isBuffer(message) ? message : Buffer.from(JSON.stringify(message)));
  }
  replies(): Array<Record<string, any>> {
    return this.received.map((entry) => JSON.parse(entry) as Record<string, any>);
  }
  get gone(): boolean {
    return this.readyState !== WebSocket.OPEN;
  }
}

/** A browser connection driven by the test. */
class FakeUpstream implements CdpTransport {
  readonly sent: string[] = [];
  closed = false;
  private listeners: Array<(message: string) => void> = [];
  private closers: Array<() => void> = [];
  send(message: string): void {
    this.sent.push(message);
  }
  onMessage(listener: (message: string) => void): void {
    this.listeners.push(listener);
  }
  onClose(listener: () => void): void {
    this.closers.push(listener);
  }
  close(): void {
    this.closed = true;
  }
  /** The browser sends a message. */
  emit(message: string): void {
    for (const listener of this.listeners) listener(message);
  }
  commands(): Array<Record<string, any>> {
    return this.sent.map((entry) => JSON.parse(entry) as Record<string, any>);
  }
}

interface Rig {
  platform: Platform;
  driver: FakeDriver;
  session: ManagedSession;
  gateway: CdpGateway;
  upstream: FakeUpstream;
  /** Opens the connection to the browser that the gateway is waiting for. */
  openUpstream(): Promise<void>;
  connect(): FakeSocket;
}

async function rig(limits: GatewayLimits = {}): Promise<Rig> {
  const { platform, driver } = harness.open();
  const session = await platform.engine.create({});
  const upstream = new FakeUpstream();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  // The session's driver connection is replaced by one the test controls.
  (session as { driverSession: DriverSession | null }).driverSession = {
    ...(session.driverSession as DriverSession),
    connect: async () => {
      await gate;
      return upstream;
    },
  };
  const gateway = new CdpGateway(
    { engine: platform.engine, tokens: platform.tokens, apiKeys: platform.apiKeys, sessionDirs: (live) => platform.resources.files.directories(live) },
    limits,
  );
  return {
    platform,
    driver,
    session,
    gateway,
    upstream,
    openUpstream: async () => {
      release();
      await new Promise((resolve) => setImmediate(resolve));
    },
    connect: () => {
      const socket = new FakeSocket();
      gateway.serve(socket as unknown as WebSocket, session);
      return socket;
    },
  };
}

describe('gateway: what a client may send', () => {
  it('applies the method policy before anything reaches the browser', async () => {
    const { session, upstream, openUpstream, connect, platform, gateway } = await rig();
    const uploads = path.join(session.workDir, 'uploads');
    mkdirSync(uploads, { recursive: true });
    writeFileSync(path.join(uploads, 'cv.pdf'), 'cv');
    writeFileSync(path.join(session.workDir, 'secret.txt'), 'secret');
    const client = connect();
    await openUpstream();
    expect(gateway.connectionCount(session.id)).toBe(1);

    client.say({ id: 1, method: 'Browser.getVersion' });
    client.say({ id: 2, method: 'Page.navigate', params: { url: 'file:///C:/Windows/win.ini' }, sessionId: 'PAGE' });
    client.say({ id: 3, method: 'DOM.setFileInputFiles', params: { nodeId: 1, files: [path.join(session.workDir, 'secret.txt')] } });
    client.say({ id: 4, method: 'DOM.setFileInputFiles', params: { nodeId: 1, files: ['uploads/cv.pdf'] } });
    client.say({ id: 5, method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: session.workDir } });
    client.say({ id: 6, method: 'Target.sendMessageToTarget', params: { message: JSON.stringify({ id: 1, method: 'Page.navigate', params: { url: 'chrome://version' } }) } });
    client.say({ id: 7, method: 'Target.exposeDevToolsProtocol', params: { targetId: 'T' } });
    client.say('{"id":8,"method":"Page.navigate"');
    client.say({ id: 9, method: 'Page.navigate', params: { url: 'https://example.com/' }, sessionId: 'PAGE' });

    const commands = upstream.commands();
    expect(commands.map((command) => command['id'])).toEqual([1, 4, 5, 9]);
    expect(commands[1]?.['params'].files).toHaveLength(1);
    expect(String(commands[1]?.['params'].files[0]).toLowerCase()).toContain(path.join('uploads', 'cv.pdf').toLowerCase());
    expect(commands[2]?.['params'].downloadPath).toBe(path.join(platform.store.paths.downloads, session.id));
    expect(JSON.stringify(commands)).not.toContain('win.ini');
    expect(JSON.stringify(commands)).not.toContain('secret.txt');

    const replies = client.replies();
    expect(replies.map((reply) => reply['id'])).toEqual([2, 3, 6, 7, undefined]);
    expect(replies[0]).toMatchObject({ id: 2, sessionId: 'PAGE', error: { code: -32000 } });
    for (const reply of replies) expect(reply['error']).toBeDefined();
    // A refusal ends nothing: the client is still connected and served.
    expect(client.gone).toBe(false);
    upstream.emit('{"id":9,"result":{"frameId":"F"},"sessionId":"PAGE"}');
    expect(client.received.at(-1)).toBe('{"id":9,"result":{"frameId":"F"},"sessionId":"PAGE"}');
  });

  it('holds the messages of a client that connects faster than the browser to the same policy, in order', async () => {
    const { upstream, openUpstream, connect } = await rig();
    const client = connect();
    client.say({ id: 1, method: 'Target.getTargets' });
    client.say({ id: 2, method: 'Target.createTarget', params: { url: 'file:///etc/passwd' } });
    client.say({ id: 3, method: 'Target.createTarget', params: { url: 'about:blank' } });
    expect(upstream.sent).toEqual([]);
    expect(client.replies()).toHaveLength(1);
    await openUpstream();
    expect(upstream.commands().map((command) => command['id'])).toEqual([1, 3]);
  });
});

describe('gateway: the token in a discovery answer', () => {
  const tokenOf = (body: string): string => String(new URL(String((JSON.parse(body) as Record<string, unknown>)['webSocketDebuggerUrl'])).searchParams.get('token'));

  it('is one token per session and caller address for as long as it is usable, and is never cached', async () => {
    const { platform } = harness.open();
    const session = await platform.engine.create({});
    const other = await platform.engine.create({});
    const describe = (id: string, remoteAddress = '127.0.0.1', document = 'json/version') =>
      platform.app.inject({ method: 'GET', url: `/cdp/${id}/${document}`, headers: AUTH, remoteAddress });
    const rows = (id: string): number => platform.store.listSessionTokens(id).length;

    const first = await describe(session.id);
    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    const token = tokenOf(first.body);
    expect(token).toMatch(/^st_/);
    for (let call = 0; call < 20; call += 1) expect(tokenOf((await describe(session.id)).body)).toBe(token);
    // The same caller written as an IPv4-mapped address is the same caller.
    expect(tokenOf((await describe(session.id, '::ffff:127.0.0.1')).body)).toBe(token);
    expect(rows(session.id)).toBe(1);
    expect((await describe(session.id, '127.0.0.1', 'json/list')).headers['cache-control']).toBe('no-store');
    expect((await describe(session.id, '127.0.0.1', 'json')).headers['cache-control']).toBe('no-store');

    // Another address and another session each get their own, usable from there and for that only.
    const elsewhere = tokenOf((await describe(session.id, '10.0.0.9')).body);
    const ofOther = tokenOf((await describe(other.id)).body);
    expect(new Set([token, elsewhere, ofOther]).size).toBe(3);
    expect(rows(session.id)).toBe(2);
    expect(rows(other.id)).toBe(1);
    expect(platform.tokens.verify(elsewhere, { sessionId: session.id, scopes: ['cdp'], remoteAddress: '127.0.0.1' })).toMatchObject({ ok: false, status: 403 });
    expect(platform.tokens.verify(elsewhere, { sessionId: session.id, scopes: ['cdp'], remoteAddress: '10.0.0.9' }).ok).toBe(true);
    expect(platform.tokens.verify(ofOther, { sessionId: session.id, scopes: ['cdp'], remoteAddress: '127.0.0.1' }).ok).toBe(false);

    // A caller that presents a session token gets that token back; nothing is issued, and the answer is not cached either.
    const own = platform.tokens.mint(session.id, 'cdp').secret;
    const echoed = await platform.app.inject({ method: 'GET', url: `/cdp/${session.id}/json/version?token=${own}`, headers: { host: HOST } });
    expect(tokenOf(echoed.body)).toBe(own);
    expect(echoed.headers['cache-control']).toBe('no-store');
    expect(rows(session.id)).toBe(3);

    // A revoked token is not handed out again.
    const held = platform.store.listSessionTokens(session.id).find((record) => record.allowedIps?.includes('127.0.0.1'));
    expect(platform.tokens.revoke(session.id, held?.id ?? '')).toBe(true);
    const afterRevocation = tokenOf((await describe(session.id)).body);
    expect(afterRevocation).not.toBe(token);
    expect(tokenOf((await describe(session.id)).body)).toBe(afterRevocation);

    // Nor is one that is about to expire: the caller gets a fresh one with its full lifetime.
    const clock = vi.spyOn(Date, 'now');
    try {
      const start = Date.now();
      clock.mockImplementation(() => start + (DISCOVERY_TOKEN_TTL_SECONDS - DISCOVERY_TOKEN_REUSE_MARGIN_SECONDS + 1) * 1000);
      const renewed = tokenOf((await describe(session.id)).body);
      expect(renewed).not.toBe(afterRevocation);
      expect(tokenOf((await describe(session.id)).body)).toBe(renewed);
    } finally {
      clock.mockRestore();
    }

    // Nothing is kept for a session that has ended.
    expect(platform.gateway.heldDiscoveryTokens).toBe(3);
    await platform.engine.terminate(session.id, 'requested');
    expect(platform.gateway.heldDiscoveryTokens).toBe(1);
    await platform.engine.terminate(other.id, 'requested');
    expect(platform.gateway.heldDiscoveryTokens).toBe(0);
  });

  it('issues nothing to a caller whose address is not known', async () => {
    const { platform } = harness.open();
    const session = await platform.engine.create({});
    for (const remoteAddress of [undefined, '', 'unknown', '/var/run/platform.sock', 'localhost']) {
      await expect(platform.gateway.describeVersion({ session, credentialQuery: '', remoteAddress }, 'ws://127.0.0.1:1')).rejects.toMatchObject({ status: 403 });
    }
    expect(platform.store.listSessionTokens(session.id)).toEqual([]);
    expect(platform.gateway.heldDiscoveryTokens).toBe(0);
    // With a token of its own such a caller is still answered.
    const answered = await platform.gateway.describeVersion({ session, credentialQuery: 'token=st_own', remoteAddress: undefined }, 'ws://127.0.0.1:1');
    expect(String(answered['webSocketDebuggerUrl'])).toContain('?token=st_own');
  });

  it('drops the tokens that expired while the platform was not running, when it starts', async () => {
    const first = harness.open();
    const session = await first.platform.engine.create({});
    const expired = first.platform.tokens.mint(session.id, 'cdp', { expiresInSeconds: -60 }).record.id;
    const live = first.platform.tokens.mint(session.id, 'live_view', { expiresInSeconds: 3600 }).record.id;
    expect(first.platform.store.listSessionTokens(session.id).map((record) => record.id).sort()).toEqual([expired, live].sort());
    await first.platform.stop();

    const second = harness.open({ dataDir: first.dataDir });
    expect(second.platform.store.listSessionTokens(session.id).map((record) => record.id)).toEqual([live]);
  });
});

describe('gateway: resource limits', () => {
  it('caps a protocol message well below what a string can hold, in both directions', async () => {
    expect(MAX_GATEWAY_MESSAGE_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_GATEWAY_MESSAGE_BYTES).toBeLessThan(0x1fffffe8);
    expect(MAX_CLIENT_BACKLOG_BYTES).toBe(64 * 1024 * 1024);

    const { upstream, openUpstream, connect, gateway, session, platform } = await rig({ maxMessageBytes: 1024 });
    const client = connect();
    await openUpstream();
    upstream.emit(JSON.stringify({ id: 1, result: { data: 'x'.repeat(100) } }));
    expect(client.received).toHaveLength(1);
    upstream.emit(JSON.stringify({ id: 2, result: { data: 'x'.repeat(2048) } }));
    expect(client.received).toHaveLength(1);
    expect(client.closedWith).toEqual({ code: 1009, reason: 'Message too large' });
    // The client is gone; the session is not.
    await waitFor(() => gateway.connectionCount(session.id) === 0);
    expect(platform.engine.get(session.id)?.phase).toBe('ready');
    // The WebSocket server refuses a larger frame from a client by itself.
    const options = (gateway as unknown as { server: { options: { maxPayload: number } } }).server.options;
    expect(options.maxPayload).toBe(1024);
  });

  it('closes a client whose message cannot be decoded, without throwing', async () => {
    const { openUpstream, connect, gateway, session, upstream } = await rig();
    const client = connect();
    const healthy = connect();
    await openUpstream();
    // Stands for a frame the runtime cannot turn into a string.
    const undecodable = { toString: () => { throw new RangeError('Cannot create a string longer than 0x1fffffe8 characters'); } };
    expect(() => client.emit('message', [undecodable, undecodable])).not.toThrow();
    expect(client.closedWith).toEqual({ code: 1009, reason: 'Message could not be decoded' });
    expect(upstream.sent).toEqual([]);
    expect(gateway.connectionCount(session.id)).toBe(1);
    healthy.say({ id: 1, method: 'Browser.getVersion' });
    expect(upstream.commands()).toHaveLength(1);
    expect(healthy.gone).toBe(false);
  });

  it('disconnects a client that stops reading once its backlog passes the bound, and keeps serving the others', async () => {
    const { upstream, openUpstream, connect, gateway, session, platform } = await rig({ maxClientBacklogBytes: 10_000 });
    const stalled = connect();
    const reader = connect();
    await openUpstream();
    stalled.reading = false;
    const frame = JSON.stringify({ method: 'Page.screencastFrame', params: { data: 'x'.repeat(3000) } });
    for (let index = 0; index < 50 && !stalled.gone; index += 1) upstream.emit(frame);

    expect(stalled.terminated).toBe(true);
    // It was cut off shortly after the bound, not after everything was queued for it.
    expect(stalled.received.length).toBeLessThan(8);
    expect(stalled.bufferedAmount).toBeLessThan(10_000 + 2 * frame.length);
    expect(reader.gone).toBe(false);
    expect(gateway.connectionCount(session.id)).toBe(1);
    expect(platform.engine.get(session.id)?.phase).toBe('ready');
    // Platform events follow the same rule.
    const lagging = connect();
    await new Promise((resolve) => setImmediate(resolve));
    lagging.reading = false;
    lagging.bufferedAmount = 10_001;
    expect(gateway.emit(session.id, 'Bonnie.note', {})).toBe(1);
    expect(lagging.terminated).toBe(true);
  });

  it('bounds what a client may send before its connection to the browser is open, by count and by size', async () => {
    const byCount = await rig({ maxPendingMessages: 5 });
    const chatty = byCount.connect();
    for (let id = 1; id <= 5; id += 1) chatty.say({ id, method: 'Browser.getVersion' });
    expect(chatty.gone).toBe(false);
    chatty.say({ id: 6, method: 'Browser.getVersion' });
    expect(chatty.closedWith).toEqual({ code: 1008, reason: 'Too many messages before the connection was ready' });
    expect(byCount.gateway.connectionCount(byCount.session.id)).toBe(0);
    await byCount.openUpstream();
    // Nothing of the dropped client reaches the browser, and the connection made for it is closed.
    expect(byCount.upstream.sent).toEqual([]);
    expect(byCount.upstream.closed).toBe(true);

    const bySize = await rig({ maxPendingBytes: 4096 });
    const heavy = bySize.connect();
    heavy.say({ id: 1, method: 'Runtime.evaluate', params: { expression: 'x'.repeat(3000) } });
    expect(heavy.gone).toBe(false);
    heavy.say({ id: 2, method: 'Runtime.evaluate', params: { expression: 'x'.repeat(3000) } });
    expect(heavy.closedWith?.code).toBe(1008);
  });

  it('releases the session connection count however a client goes', async () => {
    const { openUpstream, connect, gateway, session, platform, upstream } = await rig();
    const before = platform.engine.get(session.id)?.connections ?? 0;
    const first = connect();
    const second = connect();
    await openUpstream();
    expect(platform.engine.get(session.id)?.connections).toBe(before + 2);
    first.emit('error', new Error('socket reset'));
    second.terminate();
    expect(platform.engine.get(session.id)?.connections).toBe(before);
    expect(gateway.connectionCount(session.id)).toBe(0);
    expect(upstream.closed).toBe(true);
  });
});
