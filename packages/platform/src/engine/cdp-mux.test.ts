import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CdpMux } from './cdp-mux.js';
import { NulFrameParser, createPipeTransport } from './cdp-pipe.js';
import type { CdpTransport } from './driver.js';

type Message = Record<string, unknown>;

/** Root transport whose "browser" side is driven by the test. */
class FakeRoot implements CdpTransport {
  readonly sent: Message[] = [];
  closed = false;
  private readonly messageListeners: Array<(message: string) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private nextSession = 1;

  send(message: string): void {
    this.sent.push(JSON.parse(message) as Message);
  }
  onMessage(listener: (message: string) => void): void {
    this.messageListeners.push(listener);
  }
  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }
  close(): void {
    this.closed = true;
  }

  /** Delivers a message from the browser. */
  emit(message: Message | string): void {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    for (const listener of this.messageListeners) listener(text);
  }
  /** Simulates the pipe going away. */
  drop(): void {
    for (const listener of this.closeListeners) listener();
  }
  last(): Message {
    const message = this.sent[this.sent.length - 1];
    if (!message) throw new Error('nothing was sent');
    return message;
  }
  /** Answers the most recent command with a result, on the session it was sent to. */
  reply(result: Message = {}): void {
    const { id, sessionId } = this.last();
    this.emit(sessionId === undefined ? { id, result } : { id, result, sessionId });
  }
  /** Answers the pending attach of a new virtual connection. */
  acceptAttach(): string {
    const sessionId = `S${this.nextSession++}`;
    const request = this.last();
    expect(['Target.attachToBrowserTarget', 'Target.attachToTarget']).toContain(request['method']);
    expect(request['sessionId']).toBeUndefined();
    this.emit({ id: request['id'], result: { sessionId } });
    return sessionId;
  }
}

class Inbox {
  readonly messages: Message[] = [];
  readonly raw: string[] = [];
  closed = 0;
  constructor(readonly transport: CdpTransport) {
    transport.onMessage((message) => {
      this.raw.push(message);
      this.messages.push(JSON.parse(message) as Message);
    });
    transport.onClose(() => {
      this.closed += 1;
    });
  }
  send(message: Message): void {
    this.transport.send(JSON.stringify(message));
  }
}

async function openBrowser(mux: CdpMux, root: FakeRoot): Promise<{ inbox: Inbox; session: string }> {
  const opening = mux.openBrowserClient();
  const session = root.acceptAttach();
  return { inbox: new Inbox(await opening), session };
}

describe('CdpMux', () => {
  it('maps a browser-level client onto a private browser session and rewrites ids', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const a = await openBrowser(mux, root);
    const b = await openBrowser(mux, root);
    expect(a.session).not.toBe(b.session);

    // Both clients use the same id; the wire ids differ and each gets its own reply.
    a.inbox.send({ id: 1, method: 'Browser.getVersion' });
    const wireA = root.last();
    b.inbox.send({ id: 1, method: 'Target.getTargets', params: { filter: [] } });
    const wireB = root.last();
    expect(wireA).toMatchObject({ method: 'Browser.getVersion', sessionId: a.session });
    expect(wireB).toMatchObject({ method: 'Target.getTargets', params: { filter: [] }, sessionId: b.session });
    expect(wireA['id']).not.toBe(wireB['id']);

    root.emit({ id: wireB['id'], result: { targetInfos: [] }, sessionId: b.session });
    root.emit({ id: wireA['id'], result: { product: 'Chrome/1' }, sessionId: a.session });
    expect(a.inbox.messages).toEqual([{ id: 1, result: { product: 'Chrome/1' } }]);
    expect(b.inbox.messages).toEqual([{ id: 1, result: { targetInfos: [] } }]);

    // Errors keep their shape and lose the private session id too.
    a.inbox.send({ id: 2, method: 'Nope.nope' });
    root.emit({ id: root.last()['id'], error: { code: -32601, message: "'Nope.nope' wasn't found" }, sessionId: a.session });
    expect(a.inbox.messages[1]).toEqual({ id: 2, error: { code: -32601, message: "'Nope.nope' wasn't found" } });
    expect(mux.clientCount).toBe(2);
  });

  it('keeps auto-attach and discovery state independent between two browser-level clients', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const a = await openBrowser(mux, root);
    const b = await openBrowser(mux, root);

    a.inbox.send({ id: 7, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    expect(root.last()).toMatchObject({ method: 'Target.setAutoAttach', sessionId: a.session });
    root.reply();

    // The browser attaches the page for A only, and reports discovery to B only.
    root.emit({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'A-PAGE', targetInfo: { targetId: 'T1', type: 'page' }, waitingForDebugger: false },
      sessionId: a.session,
    });
    root.emit({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T1' } }, sessionId: b.session });
    root.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'F' } }, sessionId: 'A-PAGE' });

    expect(a.inbox.messages).toEqual([
      { id: 7, result: {} },
      {
        method: 'Target.attachedToTarget',
        params: { sessionId: 'A-PAGE', targetInfo: { targetId: 'T1', type: 'page' }, waitingForDebugger: false },
      },
      { method: 'Page.frameNavigated', params: { frame: { id: 'F' } }, sessionId: 'A-PAGE' },
    ]);
    expect(b.inbox.messages).toEqual([{ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T1' } } }]);
  });

  it('passes child sessions through for their owner and refuses them to everyone else', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const a = await openBrowser(mux, root);
    const b = await openBrowser(mux, root);

    // A attaches explicitly; ownership comes from the reply even without an event.
    a.inbox.send({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } });
    root.reply({ sessionId: 'A-PAGE' });
    expect(a.inbox.messages).toEqual([{ id: 1, result: { sessionId: 'A-PAGE' } }]);

    a.inbox.send({ id: 2, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'A-PAGE' });
    const forwarded = root.last();
    expect(forwarded).toMatchObject({ method: 'Runtime.evaluate', sessionId: 'A-PAGE' });
    root.emit(`{"id":${String(forwarded['id'])},"result":{"result":{"value":1}},"sessionId":"A-PAGE"}`);
    expect(a.inbox.raw[1]).toBe('{"id":2,"result":{"result":{"value":1}},"sessionId":"A-PAGE"}');

    // A nested session announced on A's page session belongs to A as well.
    root.emit({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'A-WORKER', targetInfo: { targetId: 'W', type: 'worker' } },
      sessionId: 'A-PAGE',
    });
    a.inbox.send({ id: 3, method: 'Runtime.enable', sessionId: 'A-WORKER' });
    expect(root.last()).toMatchObject({ method: 'Runtime.enable', sessionId: 'A-WORKER' });

    // B cannot use A's sessions, nor A's private browser session, nor an invented one.
    const sentBefore = root.sent.length;
    for (const [id, sessionId] of [
      [10, 'A-PAGE'],
      [11, 'A-WORKER'],
      [12, a.session],
      [13, 'made-up'],
    ] as const) {
      b.inbox.send({ id, method: 'Runtime.evaluate', params: { expression: 'document.cookie' }, sessionId });
    }
    expect(root.sent.length).toBe(sentBefore);
    expect(b.inbox.messages).toEqual(
      [
        [10, 'A-PAGE'],
        [11, 'A-WORKER'],
        [12, a.session],
        [13, 'made-up'],
      ].map(([id, sessionId]) => ({ id, error: { code: -32001, message: 'Session with given id not found.' }, sessionId })),
    );
    // Events of A's sessions never reach B.
    root.emit({ method: 'Runtime.consoleAPICalled', params: {}, sessionId: 'A-WORKER' });
    expect(b.inbox.messages).toHaveLength(4);

    // Detaching the page drops the page session and what was attached through it.
    root.emit({ method: 'Target.detachedFromTarget', params: { sessionId: 'A-PAGE' }, sessionId: a.session });
    const afterDetach = root.sent.length;
    a.inbox.send({ id: 4, method: 'Runtime.enable', sessionId: 'A-PAGE' });
    a.inbox.send({ id: 5, method: 'Runtime.enable', sessionId: 'A-WORKER' });
    expect(root.sent.length).toBe(afterDetach);
    expect(a.inbox.messages.slice(-2).map((message) => message['id'])).toEqual([4, 5]);
    expect(a.inbox.messages.slice(-2).every((message) => message['error'])).toBe(true);
    expect(mux.sessionCount).toBe(2);
  });

  it('opens a page-level client with attachToTarget and closes it when the page goes away', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const opening = mux.openTargetClient('PAGE-1');
    expect(root.last()).toMatchObject({ method: 'Target.attachToTarget', params: { targetId: 'PAGE-1', flatten: true } });
    const session = root.acceptAttach();
    const page = new Inbox(await opening);

    page.send({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.title' } });
    expect(root.last()).toMatchObject({ method: 'Runtime.evaluate', sessionId: session });
    root.reply({ result: { value: 'title' } });
    root.emit({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: session });
    // Root-level events are bookkeeping, not client traffic.
    root.emit({ method: 'Target.attachedToTarget', params: { sessionId: session, targetInfo: { targetId: 'PAGE-1' } } });
    expect(page.messages).toEqual([
      { id: 1, result: { result: { value: 'title' } } },
      { method: 'Page.loadEventFired', params: { timestamp: 1 } },
    ]);

    const sentBefore = root.sent.length;
    root.emit({ method: 'Target.detachedFromTarget', params: { sessionId: session } });
    expect(page.closed).toBe(1);
    expect(mux.clientCount).toBe(0);
    // The browser already dropped the session; nothing is sent for it.
    expect(root.sent.length).toBe(sentBefore);

    // A target that does not exist fails the connection attempt.
    const missing = mux.openTargetClient('nope');
    root.emit({ id: root.last()['id'], error: { code: -32602, message: 'No target with given id found' } });
    await expect(missing).rejects.toThrow('No target with given id found');
  });

  it('detaches the private session and forgets its children when a client closes', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const a = await openBrowser(mux, root);
    const b = await openBrowser(mux, root);
    root.emit({ method: 'Target.attachedToTarget', params: { sessionId: 'A-PAGE', targetInfo: {} }, sessionId: a.session });
    a.inbox.send({ id: 1, method: 'Page.captureScreenshot', sessionId: 'A-PAGE' });
    const inFlight = root.last();

    a.inbox.transport.close();
    a.inbox.transport.close();
    expect(a.inbox.closed).toBe(1);
    expect(root.last()).toMatchObject({ method: 'Target.detachFromTarget', params: { sessionId: a.session } });
    expect(root.last()['sessionId']).toBeUndefined();
    expect(root.sent.some((message) => message['method'] === 'Browser.close')).toBe(false);
    root.reply();
    expect(mux.clientCount).toBe(1);
    expect(mux.sessionCount).toBe(1);

    // Late traffic for the closed client goes nowhere; the other client is untouched.
    root.emit({ id: inFlight['id'], result: { data: 'x' }, sessionId: 'A-PAGE' });
    root.emit({ method: 'Page.loadEventFired', params: {}, sessionId: 'A-PAGE' });
    const sentBefore = root.sent.length;
    a.inbox.send({ id: 2, method: 'Browser.getVersion' });
    expect(root.sent.length).toBe(sentBefore);
    expect(a.inbox.messages.map((message) => message['method'])).toEqual(['Target.attachedToTarget']);
    b.inbox.send({ id: 1, method: 'Browser.getVersion' });
    root.reply({ product: 'x' });
    expect(b.inbox.messages).toEqual([{ id: 1, result: { product: 'x' } }]);
    expect(b.inbox.closed).toBe(0);
  });

  it('closes every client and fails pending work when the root connection goes away', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const a = await openBrowser(mux, root);
    const b = await openBrowser(mux, root);
    const command = mux.command('Browser.getVersion');
    const opening = mux.openBrowserClient();
    root.drop();
    await expect(command).rejects.toThrow('connection closed');
    await expect(opening).rejects.toThrow('connection closed');
    expect([a.inbox.closed, b.inbox.closed]).toEqual([1, 1]);
    expect(mux.isClosed).toBe(true);
    await expect(mux.openBrowserClient()).rejects.toThrow('connection closed');
    await expect(mux.command('Browser.close')).rejects.toThrow('connection closed');
  });

  it('runs its own commands on the root session and reports their errors', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const ok = mux.command<{ product: string }>('Browser.getVersion');
    expect(root.last()['sessionId']).toBeUndefined();
    root.reply({ product: 'Chrome/1' });
    expect(await ok).toEqual({ product: 'Chrome/1' });
    const bad = mux.command('Target.getTargetInfo', { targetId: 'x' });
    root.emit({ id: root.last()['id'], error: { code: -32602, message: 'No target' } });
    await expect(bad).rejects.toMatchObject({ code: -32602 });
    await expect(mux.command('Never.answers', {}, 20)).rejects.toThrow('timed out');
  });

  it('answers malformed client messages itself', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const { inbox } = await openBrowser(mux, root);
    const sentBefore = root.sent.length;
    inbox.transport.send('not json');
    inbox.transport.send('[1]');
    inbox.send({ method: 'Browser.getVersion' });
    inbox.send({ id: 'one', method: 'Browser.getVersion' });
    inbox.send({ id: 1 });
    expect(root.sent.length).toBe(sentBefore);
    expect(inbox.messages.map((message) => (message['error'] as { code: number }).code)).toEqual([
      -32700, -32700, -32600, -32600, -32600,
    ]);
  });

  it('holds messages that arrive before the client starts listening', async () => {
    const root = new FakeRoot();
    const mux = new CdpMux(root);
    const opening = mux.openBrowserClient();
    const session = root.acceptAttach();
    root.emit({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'early' } }, sessionId: session });
    const inbox = new Inbox(await opening);
    expect(inbox.messages).toEqual([{ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'early' } } }]);
  });
});

describe('NulFrameParser', () => {
  const collect = (limit?: number): { parser: NulFrameParser; out: string[] } => {
    const out: string[] = [];
    return { parser: new NulFrameParser((message) => out.push(message), limit), out };
  };

  it('splits messages on NUL across arbitrary chunk boundaries', () => {
    const messages = ['{"id":1}', '{"method":"a","params":{"text":"olá, mundo ✓"}}', '{"id":2,"result":{}}'];
    const wire = Buffer.from(messages.map((message) => `${message}\0`).join(''), 'utf8');
    for (const size of [1, 2, 3, 7, 64, wire.length]) {
      const { parser, out } = collect();
      for (let offset = 0; offset < wire.length; offset += size) parser.push(wire.subarray(offset, offset + size));
      expect(out).toEqual(messages);
      expect(parser.bufferedBytes).toBe(0);
    }
  });

  it('handles several messages in one chunk, a trailing partial one and empty frames', () => {
    const { parser, out } = collect();
    parser.push(Buffer.from('{"a":1}\0\0{"b":2}\0{"c"', 'utf8'));
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
    expect(parser.bufferedBytes).toBe(4);
    parser.push(Buffer.from(':3}\0', 'utf8'));
    expect(out[2]).toBe('{"c":3}');
  });

  it('reassembles a multi-megabyte message delivered in small chunks', () => {
    const payload = JSON.stringify({ id: 9, result: { data: 'A'.repeat(6 * 1024 * 1024) } });
    const wire = Buffer.from(`${payload}\0{"id":10}\0`, 'utf8');
    const { parser, out } = collect();
    for (let offset = 0; offset < wire.length; offset += 65_536) parser.push(wire.subarray(offset, offset + 65_536));
    expect(out).toHaveLength(2);
    expect(out[0]?.length).toBe(payload.length);
    expect(out[0] === payload).toBe(true);
    expect(out[1]).toBe('{"id":10}');
  });

  it('skips a message above the size limit and recovers on the next one', () => {
    const { parser, out } = collect(16);
    parser.push(Buffer.from('{"id":1}\0', 'utf8'));
    parser.push(Buffer.from('{"too":"long for', 'utf8'));
    parser.push(Buffer.from(' the limit"}\0{"id":2}\0', 'utf8'));
    expect(out).toEqual(['{"id":1}', '{"id":2}']);
  });
});

describe('pipe transport', () => {
  it('frames outgoing messages with NUL, parses incoming ones and reports the close once', async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const transport = createPipeTransport(toBrowser, fromBrowser);
    const received: string[] = [];
    let closed = 0;
    transport.onMessage((message) => received.push(message));
    transport.onClose(() => {
      closed += 1;
    });

    transport.send('{"id":1,"method":"Browser.getVersion"}');
    expect((toBrowser.read() as Buffer).toString('utf8')).toBe('{"id":1,"method":"Browser.getVersion"}\0');

    fromBrowser.write(Buffer.from('{"id":1,"res'));
    fromBrowser.write(Buffer.from('ult":{}}\0{"method":"x"}\0'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(['{"id":1,"result":{}}', '{"method":"x"}']);

    fromBrowser.end();
    await new Promise((resolve) => setImmediate(resolve));
    transport.close();
    expect(closed).toBe(1);
    transport.send('{"id":2}');
    expect(toBrowser.destroyed).toBe(true);
  });

  it('carries a full multiplexed exchange end to end', async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const mux = new CdpMux(createPipeTransport(toBrowser, fromBrowser));
    const wire: Array<Record<string, unknown>> = [];
    // A minimal browser on the other end of the pipe.
    const browserSide = new NulFrameParser((message) => {
      const request = JSON.parse(message) as Record<string, unknown>;
      wire.push(request);
      const result = request['method'] === 'Target.attachToBrowserTarget' ? { sessionId: 'S1' } : { echoed: request['method'] };
      const reply = request['sessionId'] ? { id: request['id'], result, sessionId: request['sessionId'] } : { id: request['id'], result };
      fromBrowser.write(`${JSON.stringify(reply)}\0`);
    });
    toBrowser.on('data', (chunk: Buffer) => browserSide.push(chunk));

    const client = await mux.openBrowserClient();
    const answer = new Promise<string>((resolve) => client.onMessage(resolve));
    client.send(JSON.stringify({ id: 41, method: 'Browser.getVersion' }));
    expect(JSON.parse(await answer)).toEqual({ id: 41, result: { echoed: 'Browser.getVersion' } });
    expect(wire.map((request) => request['sessionId'])).toEqual([undefined, 'S1']);
    mux.close();
    expect(mux.isClosed).toBe(true);
  });
});
