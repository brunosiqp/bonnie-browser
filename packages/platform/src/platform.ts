import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { ApiKeyService, parseCompatHeaders, type ApiKeyInput } from './api/auth.js';
import { checkRequestOrigin, type OriginPolicy } from './api/guards.js';
import { RateLimiter } from './api/rate-limit.js';
import type { ApiContext } from './api/route.js';
import { allRoutes, buildApiServer } from './api/server.js';
import { ChromiumProcDriver, type ChromiumProcDriverOptions } from './engine/chromium-proc.js';
import type { SessionDriver } from './engine/driver.js';
import { SessionEngine } from './engine/engine.js';
import { CdpGateway, rejectUpgrade } from './gateway/gateway.js';
import { LiveView, type LiveViewOptions } from './liveview/liveview.js';
import type { VideoEncoder } from './recording/encoder.js';
import type { FrameFilter } from './recording/recorder.js';
import { RecordingService } from './recording/service.js';
import type { EventBus } from './resources/event-bus.js';
import { Resources, type ResourcesOptions } from './resources/resources.js';
import type { PlatformSessionDefaults } from './schema/session-config.js';
import { Store } from './store/store.js';
import { SessionTokenService } from './tokens/session-tokens.js';

export const PLATFORM_VERSION = '0.1.0';
export const DEFAULT_PORT = 4780;

export interface PlatformOptions {
  /** Directory for the database, the API key file, profiles, recordings and session data. */
  dataDir: string;
  /** TCP port. `0` picks a free one. Defaults to 4780. */
  port?: number;
  /** Bind address. Defaults to `127.0.0.1`; the API is local by design. */
  host?: string;
  /**
   * API keys to accept. When omitted, the key stored in `<dataDir>/api-key`
   * is used and generated on first start. Only SHA-256 hashes reach the database.
   */
  apiKeys?: Array<string | ApiKeyInput>;
  /** Extra host names accepted in the `Host` header besides the loopback names. */
  allowedHosts?: string[];
  /** Origins accepted in the `Origin` header besides the platform's own. */
  allowedOrigins?: string[];
  /** Extra header names accepted as the API key. Defaults to `BONNIE_COMPAT_KEY_HEADERS`. */
  compatKeyHeaders?: string[];
  /** Options of the built-in `chromium-proc` driver. */
  chromium?: ChromiumProcDriverOptions;
  /** Additional drivers, by name. More can be added later with `engine.registerDriver`. */
  drivers?: Record<string, SessionDriver>;
  defaultDriver?: string;
  sessionDefaults?: Partial<PlatformSessionDefaults>;
  /** Sessions alive at once. Beyond it creation answers 429 without `Retry-After`. Defaults to 10. */
  maxConcurrentSessions?: number;
  rateLimit?: {
    /** Requests per minute per API key. Defaults to 1200. */
    requestsPerMinute?: number;
    /** Session creations per minute per API key. Defaults to 60. */
    sessionCreationsPerMinute?: number;
  };
  videoEncoder?: VideoEncoder;
  /** Runs before each recorded frame is written; see `FrameFilter`. */
  frameFilter?: FrameFilter;
  liveView?: LiveViewOptions;
  /** Webhooks, batches, volumes, extensions, certificates and the other resource modules. */
  resources?: ResourcesOptions;
}

export interface Platform {
  /** Starts listening. Resolves once the API accepts requests. */
  start(): Promise<void>;
  /** Ends every session, closes all connections and the database. */
  stop(): Promise<void>;
  /** `http://<host>:<port>` of the API. */
  readonly url: string;
  /** `ws://<host>:<port>` of the CDP gateway and live view sockets. */
  readonly wsUrl: string;
  readonly port: number;
  /** The primary API key in clear text. */
  readonly apiKey: string;
  readonly engine: SessionEngine;
  readonly gateway: CdpGateway;
  readonly liveView: LiveView;
  readonly recordings: RecordingService;
  readonly resources: Resources;
  /** Event bus: publish platform events and coordinate through named signals. */
  readonly events: EventBus;
  readonly tokens: SessionTokenService;
  readonly apiKeys: ApiKeyService;
  readonly store: Store;
  readonly app: FastifyInstance;
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Wires the store, engine, gateway, live view, recorder and REST API together. */
export function createPlatform(options: PlatformOptions): Platform {
  const host = options.host ?? '127.0.0.1';
  const store = new Store(options.dataDir);
  const apiKeys = new ApiKeyService(store, {
    compatHeaders: options.compatKeyHeaders
      ? options.compatKeyHeaders.map((name) => name.toLowerCase())
      : parseCompatHeaders(process.env['BONNIE_COMPAT_KEY_HEADERS']),
  });
  const apiKey = apiKeys.ensurePrimaryKey(options.apiKeys);

  const engine = new SessionEngine({
    store,
    defaults: options.sessionDefaults,
    maxConcurrentSessions: options.maxConcurrentSessions,
    defaultDriver: options.defaultDriver,
  });
  engine.registerDriver('chromium-proc', new ChromiumProcDriver(options.chromium));
  for (const [name, driver] of Object.entries(options.drivers ?? {})) engine.registerDriver(name, driver);

  const tokens = new SessionTokenService(store);
  // Hook order matters on shutdown: the recorder flushes before clients are dropped.
  const recordings = new RecordingService({
    engine,
    store,
    encoder: options.videoEncoder,
    frameFilter: options.frameFilter,
  });
  const resources = new Resources(
    { store, engine, apiKeys, maxConcurrentSessions: options.maxConcurrentSessions ?? 10 },
    options.resources,
  );
  const gateway = new CdpGateway({ engine, tokens, apiKeys });
  const liveView = new LiveView({ engine, tokens }, options.liveView);

  const originPolicy: OriginPolicy = {
    allowedHosts: options.allowedHosts ?? [],
    allowedOrigins: options.allowedOrigins ?? [],
  };
  const context: ApiContext = {
    store,
    engine,
    tokens,
    apiKeys,
    gateway,
    liveView,
    recordings,
    resources,
    version: PLATFORM_VERSION,
    routes: allRoutes(),
  };
  const app = buildApiServer(context, {
    originPolicy,
    requestLimiter: new RateLimiter('requests', options.rateLimit?.requestsPerMinute ?? 1200, 60_000),
    sessionLimiter: new RateLimiter('session-creation', options.rateLimit?.sessionCreationsPerMinute ?? 60, 60_000),
  });

  // WebSocket endpoints share the HTTP server and the same Host / Origin rules.
  app.server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => undefined);
    const origin = checkRequestOrigin(request.headers, originPolicy);
    if (!origin.ok) return rejectUpgrade(socket, 403, origin.message);
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      return rejectUpgrade(socket, 400, 'Malformed URL.');
    }
    if (LiveView.parseSocketPath(url.pathname)) return liveView.handleUpgrade(request, socket, head, url);
    if (CdpGateway.parsePath(url.pathname)) return gateway.handleUpgrade(request, socket, head, url);
    return rejectUpgrade(socket, 404, 'Not found.');
  });

  let port = options.port ?? DEFAULT_PORT;
  let started = false;
  let stopping: Promise<void> | null = null;

  return {
    async start(): Promise<void> {
      if (started) return;
      await engine.recover();
      await app.listen({ port, host });
      port = (app.server.address() as AddressInfo).port;
      started = true;
      await resources.start(`http://${formatHost(host)}:${port}`);
    },
    stop(): Promise<void> {
      stopping ??= (async () => {
        await engine.terminateAll('platform_stopped');
        gateway.closeAll();
        liveView.closeAll();
        // Releases the callers blocked on an event before the server waits for them.
        await resources.stop();
        await app.close();
        store.close();
      })();
      return stopping;
    },
    get url(): string {
      return `http://${formatHost(host)}:${port}`;
    },
    get wsUrl(): string {
      return `ws://${formatHost(host)}:${port}`;
    },
    get port(): number {
      return port;
    },
    apiKey,
    engine,
    gateway,
    liveView,
    recordings,
    resources,
    events: resources.events,
    tokens,
    apiKeys,
    store,
    app,
  };
}
