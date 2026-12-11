import type { Readable, Writable } from 'node:stream';
import type { CdpTransport } from './driver.js';

/**
 * Largest single protocol message accepted from the browser (matches the
 * gateway's WebSocket limit). It stays well below the longest string the
 * JavaScript engine can hold, so an accepted message can always be decoded.
 */
export const DEFAULT_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

/** A message that was not delivered. `id` is the command it answered, when that could be told. */
export interface DroppedMessage {
  id: number | null;
  reason: 'too_large' | 'undecodable';
}

const HEAD_BYTES = 64;
const REPLY_HEAD = /^\s*\{\s*"id"\s*:\s*(\d{1,15})\s*[,}]/;

/**
 * Incremental parser for the `--remote-debugging-pipe` wire format: UTF-8 JSON
 * messages separated by a NUL byte. Partial messages are kept as a list of
 * chunks and joined once, when the terminator arrives, so a large message
 * costs one copy instead of one per chunk.
 *
 * A message over the size limit, or one that cannot be decoded, is skipped
 * and reported through `onDropped`; parsing never throws.
 */
export class NulFrameParser {
  private chunks: Buffer[] = [];
  private size = 0;
  /** True while the rest of an oversized message is being skipped. */
  private discarding = false;
  /** First bytes of the message being read, kept to name the command a dropped reply belonged to. */
  private head = '';

  constructor(
    private readonly onMessage: (message: string) => void,
    private readonly maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
    private readonly onDropped: (dropped: DroppedMessage) => void = () => undefined,
  ) {}

  /** Bytes buffered for a message whose terminator has not arrived yet. */
  get bufferedBytes(): number {
    return this.size;
  }

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(0, start);
      if (end === -1) {
        this.append(chunk.subarray(start));
        return;
      }
      this.append(chunk.subarray(start, end));
      this.flush();
      start = end + 1;
    }
  }

  private append(part: Buffer): void {
    if (part.length === 0 || this.discarding) return;
    if (this.head.length < HEAD_BYTES) this.head += part.subarray(0, HEAD_BYTES - this.head.length).toString('latin1');
    if (this.size + part.length > this.maxMessageBytes) {
      this.chunks = [];
      this.size = 0;
      this.discarding = true;
      return;
    }
    this.chunks.push(part);
    this.size += part.length;
  }

  private flush(): void {
    const chunks = this.chunks;
    const wasDiscarding = this.discarding;
    const head = this.head;
    this.chunks = [];
    this.size = 0;
    this.discarding = false;
    this.head = '';
    const match = REPLY_HEAD.exec(head);
    const id = match ? Number(match[1]) : null;
    if (wasDiscarding) {
      this.onDropped({ id, reason: 'too_large' });
      return;
    }
    if (chunks.length === 0) return;
    const [first] = chunks;
    let text: string;
    try {
      text = (chunks.length === 1 && first ? first : Buffer.concat(chunks)).toString('utf8');
    } catch {
      this.onDropped({ id, reason: 'undecodable' });
      return;
    }
    this.onMessage(text);
  }
}

/**
 * Wraps the two ends of a browser debugging pipe as a protocol transport.
 * `toBrowser` is the stream the browser reads commands from (its fd 3) and
 * `fromBrowser` the one it writes replies and events to (its fd 4).
 *
 * A reply that is too large to accept reaches its sender as a protocol error
 * instead of the reply. When the browser stops reading and more than
 * `maxWriteBacklogBytes` are waiting for it, the transport closes.
 */
export function createPipeTransport(
  toBrowser: Writable,
  fromBrowser: Readable,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
  maxWriteBacklogBytes = 2 * maxMessageBytes,
): CdpTransport {
  const messageListeners: Array<(message: string) => void> = [];
  const closeListeners: Array<() => void> = [];
  let closed = false;

  const finish = (): void => {
    if (closed) return;
    closed = true;
    toBrowser.destroy();
    fromBrowser.destroy();
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // One listener failing must not keep the others from learning the pipe closed.
      }
    }
  };

  const dispatch = (message: string): void => {
    for (const listener of messageListeners) {
      try {
        listener(message);
      } catch {
        // This runs inside a stream handler: a failing listener must not surface as an uncaught error.
      }
    }
  };

  const parser = new NulFrameParser(dispatch, maxMessageBytes, (dropped) => {
    if (dropped.id === null) return;
    const message =
      dropped.reason === 'too_large'
        ? `The reply is larger than the ${maxMessageBytes} bytes a protocol message may have.`
        : 'The reply could not be decoded.';
    dispatch(JSON.stringify({ id: dropped.id, error: { code: -32000, message } }));
  });

  fromBrowser.on('data', (chunk: Buffer | string) => {
    if (closed) return;
    try {
      parser.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    } catch {
      finish();
    }
  });
  fromBrowser.on('end', finish);
  fromBrowser.on('close', finish);
  // A browser that went away surfaces as EPIPE/EOF here; both mean "closed".
  fromBrowser.on('error', finish);
  toBrowser.on('close', finish);
  toBrowser.on('error', finish);

  return {
    send: (message) => {
      if (closed || toBrowser.destroyed || !toBrowser.writable) return;
      // A browser that no longer reads its pipe is not coming back.
      if (toBrowser.writableLength > maxWriteBacklogBytes) return finish();
      try {
        toBrowser.write(`${message}\0`);
      } catch {
        finish();
      }
    },
    onMessage: (listener) => void messageListeners.push(listener),
    onClose: (listener) => void closeListeners.push(listener),
    close: finish,
  };
}
