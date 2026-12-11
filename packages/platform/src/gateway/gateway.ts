import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { extractApiKey, hasScope, type ApiKeyService } from '../api/auth.js';
import type { CdpTransport } from '../engine/driver.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { ApiError, errorBody } from '../errors.js';
import { normalizeAddress, type SessionTokenService } from '../tokens/session-tokens.js';
import { applyCdpPolicy, type CdpPolicyContext, type CdpPolicyDecision } from './cdp-policy.js';

export interface GatewayDeps {
  engine: SessionEngine;
  tokens: SessionTokenService;
  apiKeys: ApiKeyService;
  /**
   * The directories of a session that protocol clients may name: where its
   * downloads go and where files for its file inputs are taken from. Without
   * it the directories below the session's working directory are used.
   */
  sessionDirs?: (session: ManagedSession) => CdpPolicyContext;
}

export interface GatewayLimits {
  /** Largest single protocol message accepted from or sent to a client. Defaults to 256 MiB. */
  maxMessageBytes?: number;
  /** Bytes that may wait to be read by one client before it is disconnected. Defaults to 64 MiB. */
  maxClientBacklogBytes?: number;
  /** Messages one client may send before its connection to the browser is open. Defaults to 1000. */
  maxPendingMessages?: number;
  /** Total size of those messages. Defaults to 16 MiB. */
  maxPendingBytes?: number;
}

export interface GatewayAccess {
  session: ManagedSession;
  /** Query string fragment that repeats the presented session token, or '' when an API key came in a header. */
  credentialQuery: string;
  /** Address the request came from, as reported by the socket. */
  remoteAddress: string | undefined;
}

/**
 * Largest protocol message in either direction. It stays well below the
 * longest string the JavaScript engine can hold, so a message that is accepted
 * can always be decoded; screenshots, traces and documents are far smaller.
 */
export const MAX_GATEWAY_MESSAGE_BYTES = 256 * 1024 * 1024;
export const MAX_CLIENT_BACKLOG_BYTES = 64 * 1024 * 1024;
/** Lifetime of the session token placed in the WebSocket URLs of a discovery answer. */
export const DISCOVERY_TOKEN_TTL_SECONDS = 300;
/** A held discovery token is handed out again only while it has at least this long to live. */
export const DISCOVERY_TOKEN_REUSE_MARGIN_SECONDS = 60;

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
};

/** Answers a WebSocket upgrade request with a plain HTTP error and closes the socket. */
export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const body = JSON.stringify(errorBody(status, message));
  socket.write(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

function rawToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

/**
 * CDP gateway. Automation clients never talk to a browser directly: they
 * connect here, the gateway checks the credential, routes to the session's
 * driver, applies the method policy to what the client sends, counts the
 * connection for the idle timeout and can inject platform events into the
 * stream.
 *
 * Endpoints (all on the API's HTTP server):
 * - `ws://host/cdp?token=<session token>`, or `ws://host/cdp?sessionId=<id>`
 *   with an API key in a header
 * - `ws://host/cdp/<id>[/devtools/browser/<guid>|/devtools/page/<targetId>]`
 * - `http://host/cdp/<id>/json/version` and `/json/list`, with WebSocket URLs
 *   rewritten to go through the gateway.
 *
 * An API key is only ever read from a header. The one credential a URL can
 * carry is a session token.
 */
export class CdpGateway {
  private readonly server: WebSocketServer;
  private readonly clients = new Map<string, Set<WebSocket>>();
  private readonly limits: Required<GatewayLimits>;
  /** The live discovery token of each session and caller address, kept in memory only. */
  private readonly discoveryTokens = new Map<string, { sessionId: string; secret: string; expiresAt: number }>();

  constructor(
    private readonly deps: GatewayDeps,
    limits: GatewayLimits = {},
  ) {
    this.limits = {
      maxMessageBytes: limits.maxMessageBytes ?? MAX_GATEWAY_MESSAGE_BYTES,
      maxClientBacklogBytes: limits.maxClientBacklogBytes ?? MAX_CLIENT_BACKLOG_BYTES,
      maxPendingMessages: limits.maxPendingMessages ?? 1000,
      maxPendingBytes: limits.maxPendingBytes ?? 16 * 1024 * 1024,
    };
    this.server = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: this.limits.maxMessageBytes,
    });
    deps.engine.addHooks({
      onTerminating: (session) => {
        this.closeSession(session.id);
        for (const [key, entry] of this.discoveryTokens) if (entry.sessionId === session.id) this.discoveryTokens.delete(key);
      },
    });
  }

  /** Number of client connections currently proxied for a session. */
  connectionCount(sessionId: string): number {
    return this.clients.get(sessionId)?.size ?? 0;
  }

  /**
   * Hands a message to a client. A client that stopped reading is disconnected
   * once more than the allowed backlog is waiting for it, instead of being
   * buffered for without bound. Returns false when the message was not sent.
   */
  private deliver(client: WebSocket, message: string): boolean {
    if (client.readyState !== WebSocket.OPEN) return false;
    if (message.length > this.limits.maxMessageBytes) {
      client.close(1009, 'Message too large');
      return false;
    }
    if (client.bufferedAmount > this.limits.maxClientBacklogBytes) {
      // Nothing more can be told to a client that does not read.
      client.terminate();
      return false;
    }
    try {
      client.send(message);
      return true;
    } catch {
      client.terminate();
      return false;
    }
  }

  /**
   * Sends a platform event (for example `Bonnie.downloadReady`) to every
   * client connected to the session. Returns the number of clients reached.
   */
  emit(sessionId: string, method: string, params: Record<string, unknown> = {}): number {
    const sockets = this.clients.get(sessionId);
    if (!sockets) return 0;
    const message = JSON.stringify({ method, params });
    let delivered = 0;
    for (const socket of [...sockets]) {
      if (this.deliver(socket, message)) delivered += 1;
    }
    return delivered;
  }

  closeSession(sessionId: string): void {
    const sockets = this.clients.get(sessionId);
    if (!sockets) return;
    for (const socket of [...sockets]) socket.close(1001, 'Session ended');
  }

  closeAll(): void {
    for (const sessionId of [...this.clients.keys()]) this.closeSession(sessionId);
    this.server.close();
  }

  /**
   * Resolves who is asking and for which session. Accepts a session token with
   * the `cdp` scope in the query, or an API key in one of the usual headers
   * together with a session id. An API key in the query is not a credential.
   */
  authorize(
    url: URL,
    headers: IncomingMessage['headers'],
    remoteAddress: string | undefined,
    pathSessionId: string | null,
    consume: boolean,
  ): GatewayAccess {
    const requestedId = pathSessionId ?? url.searchParams.get('sessionId');
    const token = url.searchParams.get('token');
    let sessionId: string;
    let credentialQuery = '';
    if (token) {
      const check = this.deps.tokens.verify(token, {
        sessionId: requestedId ?? undefined,
        scopes: ['cdp'],
        remoteAddress,
        consume,
      });
      if (!check.ok) throw new ApiError(check.status, check.message);
      sessionId = check.token.sessionId;
      credentialQuery = `token=${encodeURIComponent(token)}`;
    } else {
      const key = extractApiKey(headers, this.deps.apiKeys.compatHeaders);
      const record = this.deps.apiKeys.authenticate(key);
      if (!record) {
        throw ApiError.unauthorized(
          key === null && url.searchParams.has('apiKey')
            ? 'An API key is accepted in a header only. Connect with a session token in the URL, or send the key in a header.'
            : undefined,
        );
      }
      // A DevTools Protocol connection is full control of the session.
      if (!hasScope(record.scopes, 'sessions:cdp')) {
        throw ApiError.forbidden('The API key does not grant sessions:cdp.');
      }
      if (!requestedId) throw ApiError.badRequest('sessionId is required.');
      sessionId = requestedId;
    }
    const session = this.deps.engine.get(sessionId);
    if (!session) throw ApiError.notFound('Session not found.');
    if (session.phase !== 'ready' || !session.driverSession) {
      throw new ApiError(400, 'The session is not ready yet.');
    }
    return { session, credentialQuery, remoteAddress };
  }

  /** `/cdp`, `/cdp/<id>` and `/cdp/<id>/devtools/...` */
  static parsePath(pathname: string): { sessionId: string | null; rest: string } | null {
    if (pathname !== '/cdp' && !pathname.startsWith('/cdp/')) return null;
    const segments = pathname.split('/').filter(Boolean).slice(1);
    const sessionId = segments[0] ?? null;
    const rest = segments.length > 1 ? `/${segments.slice(1).join('/')}` : '';
    return { sessionId, rest };
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const parsed = CdpGateway.parsePath(url.pathname);
    if (!parsed) return rejectUpgrade(socket, 404, 'Not found.');
    let access: GatewayAccess;
    try {
      access = this.authorize(url, request.headers, request.socket.remoteAddress, parsed.sessionId, true);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500;
      return rejectUpgrade(socket, status, error instanceof Error ? error.message : 'Gateway error.');
    }
    const targetPath = parsed.rest.startsWith('/devtools/page/') ? parsed.rest : undefined;
    this.server.handleUpgrade(request, socket, head, (client) => {
      this.serve(client, access.session, targetPath);
    });
  }

  private policyContext(session: ManagedSession): CdpPolicyContext {
    if (this.deps.sessionDirs) return this.deps.sessionDirs(session);
    return {
      downloadsDir: path.join(session.workDir, 'downloads'),
      fileRoots: { uploads: path.join(session.workDir, 'uploads'), 'agent-files': path.join(session.workDir, 'agent-files') },
    };
  }

  /**
   * Connects an accepted client socket to the session's browser. Everything
   * the client sends passes the method policy first; what the browser sends
   * back is relayed as long as the client keeps reading.
   */
  serve(client: WebSocket, session: ManagedSession, targetPath?: string): void {
    const { engine } = this.deps;
    const { limits } = this;
    const sessionId = session.id;
    let sockets = this.clients.get(sessionId);
    if (!sockets) {
      sockets = new Set();
      this.clients.set(sessionId, sockets);
    }
    const members = sockets;
    members.add(client);
    engine.connectionOpened(sessionId);

    let upstream: CdpTransport | null = null;
    let closed = false;
    /** Messages received before the connection to the browser was open. */
    const pending: string[] = [];
    let pendingBytes = 0;

    const finish = (): void => {
      if (closed) return;
      closed = true;
      pending.length = 0;
      members.delete(client);
      if (members.size === 0 && this.clients.get(sessionId) === members) this.clients.delete(sessionId);
      engine.connectionClosed(sessionId);
      upstream?.close();
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close();
    };

    /** Ends this client with a WebSocket close code; the session and its other clients go on. */
    const drop = (code: number, reason: string): void => {
      if (client.readyState === WebSocket.OPEN) client.close(code, reason);
      finish();
    };

    const toClient = (message: string): void => {
      if (closed) return;
      if (!this.deliver(client, message) && client.readyState !== WebSocket.OPEN) finish();
    };

    const policy = this.policyContext(session);

    client.on('message', (data: RawData) => {
      if (closed) return;
      let text: string;
      try {
        text = rawToString(data);
      } catch {
        return drop(1009, 'Message could not be decoded');
      }
      let decision: CdpPolicyDecision;
      try {
        decision = applyCdpPolicy(text, policy);
      } catch {
        return drop(1011, 'Message could not be processed');
      }
      if (decision.action === 'reject') return toClient(decision.reply);
      if (upstream) {
        try {
          upstream.send(decision.message);
        } catch {
          drop(1011, 'Could not reach the browser');
        }
        return;
      }
      pendingBytes += decision.message.length;
      if (pending.length >= limits.maxPendingMessages || pendingBytes > limits.maxPendingBytes) {
        return drop(1008, 'Too many messages before the connection was ready');
      }
      pending.push(decision.message);
    });
    client.on('close', finish);
    client.on('error', finish);

    const driverSession = session.driverSession;
    if (!driverSession) {
      drop(1011, 'Session is not running');
      return;
    }
    driverSession.connect(targetPath).then(
      (transport) => {
        if (closed) {
          transport.close();
          return;
        }
        upstream = transport;
        transport.onMessage(toClient);
        transport.onClose(finish);
        for (const message of pending.splice(0)) transport.send(message);
        pendingBytes = 0;
      },
      () => drop(1011, 'Could not reach the browser'),
    );
  }

  // --------------------------------------------------------- HTTP discovery

  /**
   * The credential the WebSocket URLs of a discovery answer carry. A caller
   * that presented a session token gets that token back; a caller that
   * presented an API key gets a short-lived `cdp` token of this one session,
   * usable from the caller's address only. The API key itself never appears.
   */
  private discoveryQuery(access: GatewayAccess): string {
    if (access.credentialQuery) return access.credentialQuery;
    const address = normalizeAddress(access.remoteAddress);
    // The token is only ever issued bound to an address; without one there is nothing to bind it to.
    if (isIP(address) === 0) {
      throw ApiError.forbidden('The address of the caller is not known. Connect with a session token instead.');
    }
    const sessionId = access.session.id;
    const cacheKey = `${sessionId}\n${address}`;
    const now = Date.now();
    const held = this.discoveryTokens.get(cacheKey);
    if (held && held.expiresAt - now > DISCOVERY_TOKEN_REUSE_MARGIN_SECONDS * 1000) {
      // Still usable for a while, and not revoked in the meantime: one token serves repeated calls.
      const check = this.deps.tokens.verify(held.secret, { sessionId, scopes: ['cdp'], remoteAddress: address, consume: false });
      if (check.ok) return `token=${encodeURIComponent(held.secret)}`;
    }
    const minted = this.deps.tokens.mint(sessionId, 'cdp', {
      expiresInSeconds: DISCOVERY_TOKEN_TTL_SECONDS,
      allowedIps: [address],
    });
    for (const [key, entry] of this.discoveryTokens) if (entry.expiresAt <= now) this.discoveryTokens.delete(key);
    this.discoveryTokens.set(cacheKey, { sessionId, secret: minted.secret, expiresAt: Date.parse(minted.record.expiresAt) });
    return `token=${encodeURIComponent(minted.secret)}`;
  }

  /** Discovery tokens currently held for reuse. */
  get heldDiscoveryTokens(): number {
    return this.discoveryTokens.size;
  }

  private rewrite(value: unknown, wsBase: string, sessionId: string, credentialQuery: string): string | undefined {
    if (typeof value !== 'string') return undefined;
    const match = /\/devtools\/(browser|page)\/[^?#\s]+/.exec(value);
    if (!match) return undefined;
    return `${wsBase}/cdp/${sessionId}${match[0]}?${credentialQuery}`;
  }

  /** `/json/version` of the session with the WebSocket URL pointing at the gateway. */
  async describeVersion(access: GatewayAccess, wsBase: string): Promise<Record<string, unknown>> {
    const driverSession = access.session.driverSession;
    if (!driverSession) throw new ApiError(400, 'The session is not running.');
    const version = { ...(await driverSession.version()) };
    const query = this.discoveryQuery(access);
    version['webSocketDebuggerUrl'] =
      this.rewrite(version['webSocketDebuggerUrl'], wsBase, access.session.id, query) ??
      `${wsBase}/cdp/${access.session.id}?${query}`;
    return version;
  }

  /** `/json/list` of the session with every WebSocket URL pointing at the gateway. */
  async describeTargets(access: GatewayAccess, wsBase: string): Promise<Array<Record<string, unknown>>> {
    const driverSession = access.session.driverSession;
    if (!driverSession) throw new ApiError(400, 'The session is not running.');
    const targets = await driverSession.targets();
    if (targets.length === 0) return [];
    const query = this.discoveryQuery(access);
    return targets.map((target) => {
      const copy = { ...target };
      const rewritten = this.rewrite(copy['webSocketDebuggerUrl'], wsBase, access.session.id, query);
      if (rewritten) copy['webSocketDebuggerUrl'] = rewritten;
      // The bundled inspector front-end would bypass the gateway.
      delete copy['devtoolsFrontendUrl'];
      delete copy['devtoolsFrontendUrlCompat'];
      return copy;
    });
  }
}
