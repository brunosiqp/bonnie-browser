import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { FileKeyProvider, Vault } from '@bonnie/vault';
import type { FastifyInstance } from 'fastify';
import type { ComputerUseAdapter } from './agent/computer-use.js';
import { InterventionRegistry } from './agent/interventions.js';
import { LlmRegistry } from './agent/llm-registry.js';
import type { LlmProvider } from './agent/llm.js';
import { AgentService } from './agent/service.js';
import { ApiKeyService, parseCompatHeaders, type ApiKeyInput } from './api/auth.js';
import { checkRequestOrigin, type OriginPolicy } from './api/guards.js';
import { RateLimiter } from './api/rate-limit.js';
import type { ApiContext } from './api/route.js';
import { allRoutes, buildApiServer } from './api/server.js';
import { Db, NOOP_EVENT_SINK, type EventSink } from './automation/db.js';
import { ChromiumProcDriver, type ChromiumProcDriverOptions } from './engine/chromium-proc.js';
import type { SessionDriver } from './engine/driver.js';
import { SessionEngine } from './engine/engine.js';
import { CdpGateway, rejectUpgrade } from './gateway/gateway.js';
import type { OtpInbox } from './identities/otp-inbox.js';
import { IdentityService } from './identities/service.js';
import { LiveView, defaultFrameAncestors, type LiveViewOptions } from './liveview/liveview.js';
import type { VideoEncoder } from './recording/encoder.js';
import type { FrameFilter } from './recording/recorder.js';
import { RecordingService } from './recording/service.js';
import type { EventBus } from './resources/event-bus.js';
import { Resources, type ResourcesOptions } from './resources/resources.js';
import type { PlatformSessionDefaults } from './schema/session-config.js';
import { Store } from './store/store.js';
import { TaskService } from './tasks/service.js';
import { SessionTokenService } from './tokens/session-tokens.js';

export const PLATFORM_VERSION = '1.0.1';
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
    /** Requests per minute per remote address on the routes that take no API key. Defaults to 600. */
    unauthenticatedRequestsPerMinute?: number;
    /** Agent access requests filed per minute per remote address. Defaults to 10. */
    accessRequestsPerMinute?: number;
  };
  videoEncoder?: VideoEncoder;
  /** Runs before each recorded frame is written; see `FrameFilter`. */
  frameFilter?: FrameFilter;
  liveView?: LiveViewOptions;
  /** Webhooks, batches, volumes, extensions, certificates and the other resource modules. */
  resources?: ResourcesOptions;
  /**
   * Vault for credentials, browser state of identities and provider keys.
   * Defaults to `<dataDir>/vault.json` with its key in `<dataDir>/vault.key`.
   */
  vault?: Vault;
  /** Receives platform events such as `identity.needs_attention` and `task.completed`. */
  events?: EventSink;
  /** Language model providers registered in code, by name. The first one is the default. */
  llmProviders?: Record<string, LlmProvider>;
  computerUseAdapters?: Record<string, ComputerUseAdapter>;
  /** Sources of one-time codes an auth flow can refer to with `otp_inbox.provider`. */
  otpInboxes?: Record<string, OtpInbox>;
  /**
   * Where an auth flow's `otp_inbox.url` may point. Public https addresses only
   * by default; `allowPrivateTargets` admits loopback and private networks,
   * `allowedTargets` lists single hosts (`host` or `host:port`).
   */
  otpInboxTargets?: { allowPrivateTargets?: boolean; allowedTargets?: string[] };
  /** Run due task schedules. Defaults to true. */
  scheduler?: boolean;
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
  readonly vault: Vault;
  readonly llm: LlmRegistry;
  readonly identities: IdentityService;
  readonly agent: AgentService;
  readonly tasks: TaskService;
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
  const gateway = new CdpGateway({
    engine,
    tokens,
    apiKeys,
    sessionDirs: (session) => resources.files.directories(session),
  });
  // The live view may be framed by the platform itself and by the origins that may call the API.
  const liveView = new LiveView(
    { engine, tokens },
    { ...options.liveView, frameAncestors: options.liveView?.frameAncestors ?? defaultFrameAncestors(options.allowedOrigins) },
  );

  const db = new Db(store.database);
  // Identity, agent and task events reach webhook subscribers through the event bus.
  const extraSink = options.events ?? NOOP_EVENT_SINK;
  const events: EventSink = {
    publish: (type, payload) => {
      resources.events.publish(type, (payload ?? {}) as Record<string, unknown>);
      extraSink.publish(type, payload);
    },
  };
  const vault =
    options.vault ??
    new Vault(path.join(store.paths.root, 'vault.json'), new FileKeyProvider(path.join(store.paths.root, 'vault.key')));
  const interventions = new InterventionRegistry(events);
  const llm = new LlmRegistry(db, vault);
  for (const [name, provider] of Object.entries(options.llmProviders ?? {})) llm.register(name, provider);
  const identities = new IdentityService({
    db,
    store,
    engine,
    vault,
    events,
    interventions,
    otpInboxes: options.otpInboxes,
    otpInboxPolicy: {
      allowPrivateTargets: options.otpInboxTargets?.allowPrivateTargets ?? false,
      allowedHosts: options.otpInboxTargets?.allowedTargets ?? [],
    },
  });
  const agent = new AgentService({
    db,
    engine,
    llm,
    identities,
    interventions,
    events,
    computerUseAdapters: options.computerUseAdapters,
  });
  const tasks = new TaskService({ db, engine, llm, identities, interventions, events });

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
    llm,
    identities,
    agent,
    tasks,
    version: PLATFORM_VERSION,
    routes: allRoutes(),
  };
  const app = buildApiServer(context, {
    originPolicy,
    requestLimiter: new RateLimiter('requests', options.rateLimit?.requestsPerMinute ?? 1200, 60_000),
    sessionLimiter: new RateLimiter('session-creation', options.rateLimit?.sessionCreationsPerMinute ?? 60, 60_000),
    publicLimiter: new RateLimiter('unauthenticated', options.rateLimit?.unauthenticatedRequestsPerMinute ?? 600, 60_000),
    pairingLimiter: new RateLimiter('agent-access-requests', options.rateLimit?.accessRequestsPerMinute ?? 10, 60_000),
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
      if (options.scheduler !== false) tasks.startScheduler();
      started = true;
      await resources.start(`http://${formatHost(host)}:${port}`);
    },
    stop(): Promise<void> {
      stopping ??= (async () => {
        tasks.stopScheduler();
        await engine.terminateAll('platform_stopped');
        await tasks.idle();
        gateway.closeAll();
        liveView.closeAll();
        // Releases the callers blocked on an event before the server waits for them.
        await resources.stop();
        await app.close();
        store.close();
        await vault.close().catch(() => undefined);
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
    vault,
    llm,
    identities,
    agent,
    tasks,
    app,
  };
}
