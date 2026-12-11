import type { CdpTransport } from './driver.js';

/**
 * Multiplexer for a single physical DevTools Protocol connection.
 *
 * A browser started with a debugging pipe has exactly one connection, but the
 * platform needs several independent ones: the controller, and one per
 * external client behind the gateway. The multiplexer gives each of them a
 * virtual connection with the same semantics as a dedicated WebSocket:
 *
 * - A browser-level client is backed by a private browser session
 *   (`Target.attachToBrowserTarget`). Its messages travel without `sessionId`
 *   on the client side and with the private session id on the wire, so target
 *   discovery and auto-attach state are per client.
 * - A page-level client is backed by `Target.attachToTarget` on that page.
 * - Sessions a client attaches (explicitly or by auto-attach) belong to that
 *   client only. Their messages pass through unchanged, and no other client
 *   can address them.
 * - Message ids are rewritten to a connection-wide sequence, so clients can
 *   never collide with each other or with the multiplexer itself.
 */

interface ProtocolMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  sessionId?: unknown;
  result?: unknown;
  error?: unknown;
}

interface SessionEntry {
  owner: VirtualClient;
  /** Session that announced this one; null for the client's own virtual session. */
  parent: string | null;
}

type Pending =
  | { kind: 'root'; method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  | { kind: 'open'; client: VirtualClient; resolve: (client: VirtualClient) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  | { kind: 'client'; client: VirtualClient; clientId: number; method: string; wireSession: string };

const ATTACH_METHODS = new Set(['Target.attachToTarget', 'Target.attachToBrowserTarget']);

export class CdpMuxError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly code?: number,
  ) {
    super(`${method}: ${message}`);
    this.name = 'CdpMuxError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class VirtualClient implements CdpTransport {
  /** Wire session id backing this client; empty until the attach reply arrives. */
  sessionId = '';
  closed = false;
  readonly pendingIds = new Set<number>();
  private readonly messageListeners: Array<(message: string) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  /** Messages that arrived before the first listener was registered. */
  private early: string[] | null = [];

  constructor(private readonly mux: CdpMux) {}

  send(message: string): void {
    this.mux.fromClient(this, message);
  }

  onMessage(listener: (message: string) => void): void {
    this.messageListeners.push(listener);
    const early = this.early;
    if (!early) return;
    this.early = null;
    for (const message of early) listener(message);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    this.mux.releaseClient(this, true);
  }

  deliver(message: string): void {
    if (this.closed) return;
    if (this.early) {
      this.early.push(message);
      return;
    }
    for (const listener of this.messageListeners) listener(message);
  }

  notifyClosed(): void {
    this.early = null;
    for (const listener of this.closeListeners) listener();
  }
}

export class CdpMux {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly clients = new Set<VirtualClient>();
  private readonly closeListeners: Array<() => void> = [];

  constructor(
    private readonly root: CdpTransport,
    private readonly defaultTimeoutMs = 30_000,
  ) {
    root.onMessage((message) => this.fromBrowser(message));
    root.onClose(() => this.handleRootClosed());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Number of virtual connections currently open. */
  get clientCount(): number {
    return this.clients.size;
  }

  /** Number of protocol sessions (virtual and child) currently tracked. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  /** Runs a command on the root connection, outside every client's session. */
  command<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new CdpMuxError(method, 'connection closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpMuxError(method, `timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { kind: 'root', method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.root.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Opens a virtual browser-level connection. */
  openBrowserClient(): Promise<CdpTransport> {
    return this.open('Target.attachToBrowserTarget', {});
  }

  /** Opens a virtual connection to one target, like `/devtools/page/<targetId>`. */
  openTargetClient(targetId: string): Promise<CdpTransport> {
    return this.open('Target.attachToTarget', { targetId, flatten: true });
  }

  /** Closes the root connection and, with it, every virtual connection. */
  close(): void {
    if (this.closed) return;
    this.root.close();
    this.handleRootClosed();
  }

  private open(method: string, params: Record<string, unknown>): Promise<CdpTransport> {
    if (this.closed) return Promise.reject(new CdpMuxError(method, 'connection closed'));
    const id = this.nextId++;
    const client = new VirtualClient(this);
    return new Promise<CdpTransport>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpMuxError(method, `timed out after ${this.defaultTimeoutMs} ms`));
      }, this.defaultTimeoutMs);
      this.pending.set(id, { kind: 'open', client, resolve, reject, timer });
      this.root.send(JSON.stringify({ id, method, params }));
    });
  }

  // ------------------------------------------------------- client → browser

  /** @internal Called by a virtual connection for every message its user sends. */
  fromClient(client: VirtualClient, raw: string): void {
    if (this.closed || client.closed) return;
    let message: ProtocolMessage;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) throw new Error('not an object');
      message = parsed;
    } catch {
      client.deliver(JSON.stringify({ error: { code: -32700, message: 'Message must be a valid JSON' } }));
      return;
    }
    const clientId = message.id;
    if (typeof clientId !== 'number' || !Number.isSafeInteger(clientId)) {
      client.deliver(JSON.stringify({ error: { code: -32600, message: "Message must have integer 'id' property" } }));
      return;
    }
    if (typeof message.method !== 'string') {
      client.deliver(
        JSON.stringify({ id: clientId, error: { code: -32600, message: "Message must have string 'method' property" } }),
      );
      return;
    }
    let wireSession = client.sessionId;
    if (message.sessionId !== undefined) {
      const requested = message.sessionId;
      if (typeof requested !== 'string' || this.sessions.get(requested)?.owner !== client) {
        // Unknown and foreign sessions look the same to the client: not found.
        client.deliver(
          JSON.stringify({
            id: clientId,
            error: { code: -32001, message: 'Session with given id not found.' },
            ...(typeof requested === 'string' ? { sessionId: requested } : {}),
          }),
        );
        return;
      }
      wireSession = requested;
    }
    const id = this.nextId++;
    this.pending.set(id, { kind: 'client', client, clientId, method: message.method, wireSession });
    client.pendingIds.add(id);
    this.root.send(JSON.stringify({ ...message, id, sessionId: wireSession }));
  }

  // ------------------------------------------------------- browser → client

  private fromBrowser(raw: string): void {
    if (this.closed) return;
    let message: ProtocolMessage;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      message = parsed;
    } catch {
      return;
    }
    if (typeof message.id === 'number') this.handleReply(message.id, message, raw);
    else if (typeof message.method === 'string') this.handleEvent(message.method, message, raw);
  }

  private handleReply(id: number, message: ProtocolMessage, raw: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);

    if (pending.kind === 'root') {
      clearTimeout(pending.timer);
      if (isRecord(message.error)) {
        const { message: text, code } = message.error;
        pending.reject(
          new CdpMuxError(pending.method, typeof text === 'string' ? text : 'protocol error', typeof code === 'number' ? code : undefined),
        );
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (pending.kind === 'open') {
      clearTimeout(pending.timer);
      const sessionId = isRecord(message.result) ? message.result['sessionId'] : undefined;
      if (typeof sessionId !== 'string' || !sessionId) {
        const text = isRecord(message.error) && typeof message.error['message'] === 'string' ? message.error['message'] : 'no session';
        pending.reject(new CdpMuxError('connect', text));
        return;
      }
      // Registered before anything else in this read is dispatched, so no event of the new session is lost.
      pending.client.sessionId = sessionId;
      this.sessions.set(sessionId, { owner: pending.client, parent: null });
      this.clients.add(pending.client);
      pending.resolve(pending.client);
      return;
    }

    const { client, clientId } = pending;
    client.pendingIds.delete(id);
    if (client.closed) return;
    // A reply made up on this side of the pipe (for one that could not be read) names no session:
    // it belongs to the session the command was sent to.
    const named = typeof message.sessionId === 'string';
    const wireSession = named ? (message.sessionId as string) : pending.wireSession || undefined;
    if (ATTACH_METHODS.has(pending.method) && isRecord(message.result)) {
      const attached = message.result['sessionId'];
      if (typeof attached === 'string' && attached && !this.sessions.has(attached)) {
        this.sessions.set(attached, { owner: client, parent: wireSession ?? client.sessionId });
      }
    }
    if (wireSession === undefined || wireSession === client.sessionId) {
      const rest: ProtocolMessage = { ...message, id: clientId };
      delete rest.sessionId;
      client.deliver(JSON.stringify(rest));
      return;
    }
    // Child sessions keep their id on both sides. Replies can be large
    // (screenshots, traces), so swap the id in place when the layout allows.
    const prefix = `{"id":${id},`;
    if (named && raw.startsWith(prefix)) client.deliver(`{"id":${clientId},${raw.slice(prefix.length)}`);
    else client.deliver(JSON.stringify({ ...message, id: clientId, sessionId: wireSession }));
  }

  private handleEvent(method: string, message: ProtocolMessage, raw: string): void {
    const params = isRecord(message.params) ? message.params : {};
    const subject = typeof params['sessionId'] === 'string' ? params['sessionId'] : null;

    if (typeof message.sessionId !== 'string') {
      // Root-level events are the multiplexer's own bookkeeping; clients never see them.
      if (method === 'Target.detachedFromTarget' && subject) {
        const entry = this.sessions.get(subject);
        // The browser dropped a virtual session, for example because its page was closed.
        if (entry && entry.parent === null) this.releaseClient(entry.owner, false);
      }
      return;
    }

    const entry = this.sessions.get(message.sessionId);
    if (!entry) return;
    const client = entry.owner;
    if (subject) {
      if (method === 'Target.attachedToTarget') {
        this.sessions.set(subject, { owner: client, parent: message.sessionId });
      } else if (method === 'Target.detachedFromTarget') {
        this.forgetSession(subject, client);
      }
    }
    if (entry.parent === null) {
      const rest: ProtocolMessage = { ...message };
      delete rest.sessionId;
      client.deliver(JSON.stringify(rest));
    } else {
      client.deliver(raw);
    }
  }

  /** Removes a child session and everything that was attached through it. */
  private forgetSession(sessionId: string, owner: VirtualClient): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.owner !== owner || entry.parent === null) return;
    const doomed = new Set([sessionId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [id, candidate] of this.sessions) {
        if (candidate.parent !== null && doomed.has(candidate.parent) && !doomed.has(id)) {
          doomed.add(id);
          grew = true;
        }
      }
    }
    for (const id of doomed) this.sessions.delete(id);
  }

  // ---------------------------------------------------------------- closing

  /** @internal Ends one virtual connection; the browser keeps running. */
  releaseClient(client: VirtualClient, detach: boolean): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    for (const [id, entry] of this.sessions) {
      if (entry.owner === client) this.sessions.delete(id);
    }
    for (const id of client.pendingIds) this.pending.delete(id);
    client.pendingIds.clear();
    if (detach && !this.closed && client.sessionId) {
      // Detaching the virtual session also detaches everything attached through it.
      this.command('Target.detachFromTarget', { sessionId: client.sessionId }).catch(() => undefined);
    }
    client.notifyClosed();
  }

  private handleRootClosed(): void {
    if (this.closed) return;
    this.closed = true;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      if (entry.kind === 'client') continue;
      clearTimeout(entry.timer);
      entry.reject(new CdpMuxError(entry.kind === 'root' ? entry.method : 'connect', 'connection closed'));
    }
    for (const client of [...this.clients]) this.releaseClient(client, false);
    this.sessions.clear();
    for (const listener of this.closeListeners) listener();
  }
}
