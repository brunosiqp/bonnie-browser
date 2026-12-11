import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { BrowserController } from '../engine/controller.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { mouseDown, mouseMove, mouseUp, scroll, type MouseButton } from '../engine/input.js';
import { ApiError } from '../errors.js';
import { rejectUpgrade } from '../gateway/gateway.js';
import type { SessionTokenService } from '../tokens/session-tokens.js';
import { renderLiveViewPage, type LiveViewPage } from './page.js';

export interface LiveViewOptions {
  /**
   * CSP `frame-ancestors` sources: who may embed the live view in a frame.
   * Defaults to `'self'` plus the platform's `allowedOrigins`. List more
   * origins to embed it elsewhere; `['*']` lets any page embed it.
   */
  frameAncestors?: string[];
}

/** A CSP source expression: no separators that could start another directive or header value. */
const CSP_SOURCE = /^[A-Za-z0-9'*][A-Za-z0-9'*:/.\-_[\]]*$/;

/** The `frame-ancestors` sources that are safe to put in the header; anything else is left out. */
export function sanitizeFrameAncestors(sources: readonly string[]): string[] {
  return [...new Set(sources.map((source) => source.trim().replace(/\/+$/, '')).filter((source) => CSP_SOURCE.test(source)))];
}

/** Who may frame the live view when nothing else is configured: the platform and its allowed origins. */
export function defaultFrameAncestors(allowedOrigins: readonly string[] = []): string[] {
  return sanitizeFrameAncestors(["'self'", ...allowedOrigins]);
}

export interface LiveViewDeps {
  engine: SessionEngine;
  tokens: SessionTokenService;
}

const VIEW_SCOPES = ['live_view', 'live_view_read_only'] as const;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const button = (value: unknown): MouseButton =>
  value === 'middle' || value === 'right' ? value : 'left';

/**
 * Live view: an embeddable page that shows a screencast of the session's
 * active page and, for tokens with the `live_view` scope, forwards mouse and
 * keyboard input. It works the same for every driver because it only uses the
 * session's protocol connection.
 */
export class LiveView {
  private readonly server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  private readonly clients = new Map<string, Set<WebSocket>>();

  constructor(
    private readonly deps: LiveViewDeps,
    private readonly options: LiveViewOptions = {},
  ) {
    deps.engine.addHooks({ onTerminating: (session) => this.closeSession(session.id) });
  }

  viewerCount(sessionId: string): number {
    return this.clients.get(sessionId)?.size ?? 0;
  }

  closeSession(sessionId: string): void {
    for (const socket of [...(this.clients.get(sessionId) ?? [])]) socket.close(1001, 'Session ended');
  }

  closeAll(): void {
    for (const sessionId of [...this.clients.keys()]) this.closeSession(sessionId);
    this.server.close();
  }

  private authorize(
    sessionId: string,
    token: string | null,
    remoteAddress: string | undefined,
    consume: boolean,
  ): { session: ManagedSession & { controller: BrowserController }; readOnly: boolean } {
    const check = this.deps.tokens.verify(token, { sessionId, scopes: VIEW_SCOPES, remoteAddress, consume: false });
    if (!check.ok) throw new ApiError(check.status, check.message);
    const session = this.deps.engine.get(sessionId);
    if (!session || session.phase !== 'ready' || !session.controller) {
      throw ApiError.notFound('Session not found or not running.');
    }
    // Spend a single-use token only once everything else checked out.
    if (consume) {
      const spent = this.deps.tokens.verify(token, { sessionId, scopes: VIEW_SCOPES, remoteAddress, consume: true });
      if (!spent.ok) throw new ApiError(spent.status, spent.message);
    }
    return {
      session: session as ManagedSession & { controller: BrowserController },
      readOnly: check.token.scope === 'live_view_read_only' || session.settings.liveViewReadOnly,
    };
  }

  /** Serves `/live/<sessionId>?token=...`. Opening the page does not use up a single-use token. */
  page(sessionId: string, token: string | null, remoteAddress: string | undefined, host: string): LiveViewPage {
    this.authorize(sessionId, token, remoteAddress, false);
    const ancestors = sanitizeFrameAncestors(this.options.frameAncestors ?? defaultFrameAncestors());
    return renderLiveViewPage(randomBytes(18).toString('base64'), host, ancestors);
  }

  static parseSocketPath(pathname: string): string | null {
    const match = /^\/live\/([^/]+)\/ws\/?$/.exec(pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }

  /** Handles the `/live/<sessionId>/ws?token=...` upgrade. This is where a single-use token is spent. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const sessionId = LiveView.parseSocketPath(url.pathname);
    if (!sessionId) return rejectUpgrade(socket, 404, 'Not found.');
    let access: ReturnType<LiveView['authorize']>;
    try {
      access = this.authorize(sessionId, url.searchParams.get('token'), request.socket.remoteAddress, true);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500;
      return rejectUpgrade(socket, status, error instanceof Error ? error.message : 'Live view error.');
    }
    this.server.handleUpgrade(request, socket, head, (client) => {
      this.serve(client, access.session, access.readOnly);
    });
  }

  private serve(client: WebSocket, session: ManagedSession & { controller: BrowserController }, readOnly: boolean): void {
    const { engine } = this.deps;
    const controller = session.controller;
    const sockets = this.clients.get(session.id) ?? new Set<WebSocket>();
    this.clients.set(session.id, sockets);
    sockets.add(client);
    engine.connectionOpened(session.id);

    client.send(JSON.stringify({ type: 'hello', sessionId: session.id, readOnly }));
    let lastSize = '';
    const unsubscribe = controller.subscribeFrames((frame) => {
      if (client.readyState !== WebSocket.OPEN) return;
      // A slow viewer drops frames instead of building an unbounded queue.
      if (client.bufferedAmount > MAX_BUFFERED_BYTES) return;
      const size = `${frame.deviceWidth}x${frame.deviceHeight}`;
      if (size !== lastSize) {
        lastSize = size;
        client.send(
          JSON.stringify({ type: 'meta', deviceWidth: frame.deviceWidth, deviceHeight: frame.deviceHeight }),
        );
      }
      client.send(frame.data, { binary: true });
    });

    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      unsubscribe();
      sockets.delete(client);
      if (sockets.size === 0) this.clients.delete(session.id);
      engine.connectionClosed(session.id);
    };
    client.on('close', finish);
    client.on('error', finish);

    client.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(data.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof message['type'] !== 'string') return;
      if (readOnly) {
        // Enforced here, on the server: a read-only viewer can never drive the browser.
        client.send(JSON.stringify({ type: 'error', code: 'read_only', message: 'This live view is read-only.' }));
        return;
      }
      void this.dispatchInput(controller, message).catch(() => undefined);
    });
  }

  private async dispatchInput(controller: BrowserController, message: Record<string, unknown>): Promise<void> {
    const page = controller.activePage();
    if (!page) return;
    const send = controller.sender(page);
    const pointer = controller.pointer;
    const modifiers = num(message['modifiers']) ?? 0;
    switch (message['type']) {
      case 'mouse': {
        const x = num(message['x']);
        const y = num(message['y']);
        if (x === null || y === null) return;
        const clickCount = Math.min(3, Math.max(1, num(message['clickCount']) ?? 1));
        if (message['action'] === 'down') await mouseDown(send, pointer, x, y, button(message['button']), clickCount);
        else if (message['action'] === 'up') await mouseUp(send, pointer, x, y, button(message['button']), clickCount);
        else await mouseMove(send, pointer, x, y);
        return;
      }
      case 'wheel': {
        const x = num(message['x']);
        const y = num(message['y']);
        if (x === null || y === null) return;
        await scroll(send, pointer, {
          x,
          y,
          deltaX: num(message['deltaX']) ?? 0,
          deltaY: num(message['deltaY']) ?? 0,
        });
        return;
      }
      case 'key': {
        const key = typeof message['key'] === 'string' ? message['key'] : '';
        if (!key) return;
        const keyCode = num(message['keyCode']) ?? 0;
        const command = (modifiers & (1 | 2 | 4)) !== 0;
        const text = key === 'Enter' ? '\r' : Array.from(key).length === 1 && !command ? key : undefined;
        const down = message['action'] === 'down';
        await send('Input.dispatchKeyEvent', {
          type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
          key,
          code: typeof message['code'] === 'string' ? message['code'] : '',
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          modifiers,
          ...(down && text ? { text, unmodifiedText: text } : {}),
        });
        return;
      }
      case 'text': {
        if (typeof message['text'] === 'string' && message['text'].length <= 100_000) {
          await send('Input.insertText', { text: message['text'] });
        }
        return;
      }
      default:
        return;
    }
  }
}
