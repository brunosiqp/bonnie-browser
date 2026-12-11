import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CdpMux } from './cdp-mux.js';
import { DEFAULT_MAX_MESSAGE_BYTES, NulFrameParser, createPipeTransport, type DroppedMessage } from './cdp-pipe.js';

const frame = (value: unknown): Buffer => Buffer.concat([Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), Buffer.from([0])]);
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('debugging pipe: message size', () => {
  it('accepts messages up to a limit that a string can always hold', () => {
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBe(256 * 1024 * 1024);
    // The longest string of the runtime is a little under 512 MiB.
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBeLessThan(0x1fffffe8);
  });

  it('skips a message over the limit, says which command it answered and goes on parsing', () => {
    const messages: string[] = [];
    const dropped: DroppedMessage[] = [];
    const parser = new NulFrameParser((message) => messages.push(message), 64, (entry) => dropped.push(entry));
    const big = JSON.stringify({ id: 41, result: { data: 'x'.repeat(200) } });
    const event = JSON.stringify({ method: 'Tracing.dataCollected', params: { value: 'y'.repeat(200) } });
    // Delivered in pieces, as a pipe does.
    for (const piece of [frame({ id: 1, result: {} }), Buffer.from(big.slice(0, 10)), Buffer.from(big.slice(10, 90)), frame(big.slice(90)), frame(event), frame({ id: 2, result: {} })]) {
      expect(() => parser.push(piece)).not.toThrow();
    }
    expect(messages).toEqual(['{"id":1,"result":{}}', '{"id":2,"result":{}}']);
    expect(dropped).toEqual([
      { id: 41, reason: 'too_large' },
      { id: null, reason: 'too_large' },
    ]);
    expect(parser.bufferedBytes).toBe(0);
  });

  it('reports a message that cannot be decoded instead of throwing', () => {
    const messages: string[] = [];
    const dropped: DroppedMessage[] = [];
    const parser = new NulFrameParser((message) => messages.push(message), 1024, (entry) => dropped.push(entry));
    const body = Buffer.from('{"id":7,"result":{}}');
    // Stands for a buffer the runtime cannot turn into a string.
    const stubborn = Object.assign(Buffer.from(body), { toString: (encoding?: string) => { if (encoding === 'utf8') throw new RangeError('Cannot create a string longer than 0x1fffffe8 characters'); return Buffer.prototype.toString.call(body, 'latin1'); } });
    const terminated = Object.assign(stubborn, {
      indexOf: () => -1,
      subarray: () => stubborn,
    });
    expect(() => parser.push(terminated)).not.toThrow();
    expect(() => parser.push(Buffer.from([0]))).not.toThrow();
    expect(dropped).toEqual([{ id: 7, reason: 'undecodable' }]);
    parser.push(frame({ id: 8, result: {} }));
    expect(messages).toEqual(['{"id":8,"result":{}}']);
  });

  it('answers the sender of a command whose reply was too large with a protocol error', async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const transport = createPipeTransport(toBrowser, fromBrowser, 128);
    const received: Array<Record<string, any>> = [];
    transport.onMessage((message) => received.push(JSON.parse(message) as Record<string, any>));
    fromBrowser.write(frame({ id: 5, result: { data: 'z'.repeat(500) } }));
    fromBrowser.write(frame({ method: 'Page.loadEventFired', params: {} }));
    await tick();
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ id: 5, error: { code: -32000 } });
    expect(received[0]?.['error'].message).toContain('128 bytes');
    expect(received[1]).toEqual({ method: 'Page.loadEventFired', params: {} });
  });

  it('keeps a failing listener from surfacing in the stream handler', async () => {
    const fromBrowser = new PassThrough();
    const transport = createPipeTransport(new PassThrough(), fromBrowser);
    const seen: string[] = [];
    transport.onMessage(() => {
      throw new Error('listener failed');
    });
    transport.onMessage((message) => seen.push(message));
    const errors: unknown[] = [];
    fromBrowser.on('error', (error) => errors.push(error));
    fromBrowser.write(frame({ id: 1, result: {} }));
    await tick();
    expect(seen).toEqual(['{"id":1,"result":{}}']);
    expect(errors).toEqual([]);
  });

  it('closes when the browser stops reading and too much is waiting for it', () => {
    // A stream that never drains: everything written stays buffered.
    const stuck = new Writable({ highWaterMark: 16, write: () => undefined });
    const transport = createPipeTransport(stuck, new PassThrough(), 1024, 4096);
    let closed = 0;
    transport.onClose(() => {
      closed += 1;
    });
    const command = JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'x'.repeat(1000) } });
    for (let index = 0; index < 20 && closed === 0; index += 1) transport.send(command);
    expect(closed).toBe(1);
    expect(stuck.destroyed).toBe(true);
    expect(stuck.writableLength).toBeLessThan(4096 + 2 * command.length);
    expect(() => transport.send(command)).not.toThrow();
  });
});

describe('debugging pipe: an oversized reply reaches the client that asked', () => {
  it('routes the error to the right virtual connection, on the session the command was sent to', async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const written: Array<Record<string, any>> = [];
    let partial = '';
    toBrowser.on('data', (chunk: Buffer) => {
      partial += chunk.toString('utf8');
      const parts = partial.split('\0');
      partial = parts.pop() ?? '';
      for (const part of parts) written.push(JSON.parse(part) as Record<string, any>);
    });
    const mux = new CdpMux(createPipeTransport(toBrowser, fromBrowser, 256));

    const open = async (session: string) => {
      const opening = mux.openBrowserClient();
      await tick();
      fromBrowser.write(frame({ id: written.at(-1)?.['id'], result: { sessionId: session } }));
      const transport = await opening;
      const inbox: Array<Record<string, any>> = [];
      transport.onMessage((message) => inbox.push(JSON.parse(message) as Record<string, any>));
      return { transport, inbox };
    };
    const a = await open('A');
    const b = await open('B');

    // Client A attaches a page session and asks it for something large.
    a.transport.send(JSON.stringify({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'T', flatten: true } }));
    await tick();
    fromBrowser.write(frame({ id: written.at(-1)?.['id'], result: { sessionId: 'PAGE' }, sessionId: 'A' }));
    await tick();
    a.transport.send(JSON.stringify({ id: 2, method: 'Page.captureScreenshot', sessionId: 'PAGE' }));
    a.transport.send(JSON.stringify({ id: 3, method: 'Browser.getVersion' }));
    await tick();
    const [screenshot, version] = written.slice(-2);
    fromBrowser.write(frame({ id: screenshot?.['id'], result: { data: 'p'.repeat(2000) }, sessionId: 'PAGE' }));
    fromBrowser.write(frame({ id: version?.['id'], result: { product: 'p'.repeat(2000) }, sessionId: 'A' }));
    await tick();

    expect(a.inbox.slice(-2)).toEqual([
      { id: 2, error: { code: -32000, message: expect.stringContaining('256 bytes') }, sessionId: 'PAGE' },
      { id: 3, error: { code: -32000, message: expect.stringContaining('256 bytes') } },
    ]);
    expect(b.inbox).toEqual([]);
    expect(mux.isClosed).toBe(false);
  });
});
