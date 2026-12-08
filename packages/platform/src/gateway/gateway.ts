import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { extractApiKey, hasScope, type ApiKeyService } from '../api/auth.js';
import type { CdpTransport } from '../engine/driver.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { ApiError, errorBody } from '../errors.js';
import type { SessionTokenService } from '../tokens/session-tokens.js';

export interface GatewayDeps {
  engine: SessionEngine;
  tokens: SessionTokenService;
  apiKeys: ApiKeyService;
}

export interface GatewayAccess {
  session: ManagedSession;
  /** Query string fragment that repeats the presented credential, or '' when it came in a header. */
  credentialQuery: string;
}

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
 * driver, counts the connection for the idle timeout and can inject platform
 * events into the stream.
 *
 * Endpoints (all on the API's HTTP server):
 * - `ws://host/cdp?sessionId=<id>&apiKey=<key>` or `ws://host/cdp?token=<session token>`
 * - `ws://host/cdp/<id>[/devtools/browser/<guid>|/devtools/page/<targetId>]`
 * - `http://host/cdp/<id>/json/version` and `/json/list`, with WebSocket URLs
 *   rewritten to go through the gateway.
 */
export class CdpGateway {
  private readonly server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 512 * 1024 * 1024,
  });
  private readonly clients = new Map<string, Set<WebSocket>>();

  constructor(private readonly deps: GatewayDeps) {
    deps.engine.addHooks({
      onTerminating: (session) => this.closeSession(session.id),
    });
  }

  /** Number of client connections currently proxied for a session. */
  connectionCount(sessionId: string): number {
    return this.clients.get(sessionId)?.size ?? 0;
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
    for (const socket of sockets) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      socket.send(message);
      delivered += 1;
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
   * the `cdp` scope, or an API key (query `apiKey`, or the usual headers)
   * together with a session id.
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
      const fromQuery = url.searchParams.get('apiKey');
      const key = fromQuery ?? extractApiKey(headers, this.deps.apiKeys.compatHeaders);
      const record = this.deps.apiKeys.authenticate(key);
      if (!record) throw ApiError.unauthorized();
      if (!hasScope(record.scopes, 'sessions:control')) {
        throw ApiError.forbidden('The API key does not grant sessions:control.');
      }
      if (!requestedId) throw ApiError.badRequest('sessionId is required.');
      sessionId = requestedId;
      if (fromQuery) credentialQuery = `apiKey=${encodeURIComponent(fromQuery)}`;
    }
    const session = this.deps.engine.get(sessionId);
    if (!session) throw ApiError.notFound('Session not found.');
    if (session.phase !== 'ready' || !session.driverSession) {
      throw new ApiError(400, 'The session is not ready yet.');
    }
    return { session, credentialQuery };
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
      this.proxy(client, access.session, targetPath);
    });
  }

  private proxy(client: WebSocket, session: ManagedSession, targetPath: string | undefined): void {
    const { engine } = this.deps;
    const sessionId = session.id;
    let sockets = this.clients.get(sessionId);
    if (!sockets) {
      sockets = new Set();
      this.clients.set(sessionId, sockets);
    }
    sockets.add(client);
    engine.connectionOpened(sessionId);

    let upstream: CdpTransport | null = null;
    let closed = false;
    const backlog: string[] = [];

    const finish = (): void => {
      if (closed) return;
      closed = true;
      sockets.delete(client);
      if (sockets.size === 0) this.clients.delete(sessionId);
      engine.connectionClosed(sessionId);
      upstream?.close();
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close();
    };

    client.on('message', (data) => {
      const text = rawToString(data);
      if (upstream) upstream.send(text);
      else backlog.push(text);
    });
    client.on('close', finish);
    client.on('error', finish);

    const driverSession = session.driverSession;
    if (!driverSession) {
      client.close(1011, 'Session is not running');
      return;
    }
    driverSession.connect(targetPath).then(
      (transport) => {
        if (closed) {
          transport.close();
          return;
        }
        upstream = transport;
        transport.onMessage((message) => {
          if (client.readyState === WebSocket.OPEN) client.send(message);
        });
        transport.onClose(finish);
        for (const message of backlog.splice(0)) transport.send(message);
      },
      () => {
        client.close(1011, 'Could not reach the browser');
        finish();
      },
    );
  }

  // --------------------------------------------------------- HTTP discovery

  private rewrite(value: unknown, wsBase: string, sessionId: string, credentialQuery: string): string | undefined {
    if (typeof value !== 'string') return undefined;
    const match = /\/devtools\/(browser|page)\/[^?#\s]+/.exec(value);
    if (!match) return undefined;
    return `${wsBase}/cdp/${sessionId}${match[0]}${credentialQuery ? `?${credentialQuery}` : ''}`;
  }

  /** `/json/version` of the session with the WebSocket URL pointing at the gateway. */
  async describeVersion(access: GatewayAccess, wsBase: string): Promise<Record<string, unknown>> {
    const driverSession = access.session.driverSession;
    if (!driverSession) throw new ApiError(400, 'The session is not running.');
    const version = { ...(await driverSession.version()) };
    version['webSocketDebuggerUrl'] =
      this.rewrite(version['webSocketDebuggerUrl'], wsBase, access.session.id, access.credentialQuery) ??
      `${wsBase}/cdp/${access.session.id}${access.credentialQuery ? `?${access.credentialQuery}` : ''}`;
    return version;
  }

  /** `/json/list` of the session with every WebSocket URL pointing at the gateway. */
  async describeTargets(access: GatewayAccess, wsBase: string): Promise<Array<Record<string, unknown>>> {
    const driverSession = access.session.driverSession;
    if (!driverSession) throw new ApiError(400, 'The session is not running.');
    const targets = await driverSession.targets();
    return targets.map((target) => {
      const copy = { ...target };
      const rewritten = this.rewrite(copy['webSocketDebuggerUrl'], wsBase, access.session.id, access.credentialQuery);
      if (rewritten) copy['webSocketDebuggerUrl'] = rewritten;
      // The bundled inspector front-end would bypass the gateway.
      delete copy['devtoolsFrontendUrl'];
      delete copy['devtoolsFrontendUrlCompat'];
      return copy;
    });
  }
}
