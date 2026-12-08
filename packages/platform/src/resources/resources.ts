import path from 'node:path';
import type { Vault } from '@bonnie/vault';
import type { ApiKeyService } from '../api/auth.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import type { Store } from '../store/store.js';
import { AgentAccessService, type AgentAccessOptions } from './agent-access.js';
import { BatchService, type BatchOptions } from './batches.js';
import { CaptchaWatch } from './captcha.js';
import { CertificateService, type CertificateOptions } from './certificates.js';
import { Db } from './db.js';
import { EventBus, type EventBusOptions } from './event-bus.js';
import { ExtensionService, type ExtensionOptions } from './extensions.js';
import { IntegrationService } from './integrations.js';
import { SecretStore } from './secret-store.js';
import { SessionFileService, type SessionFileOptions } from './session-files.js';
import { SessionNetwork } from './session-network.js';
import { UrlSigner } from './signed-urls.js';
import { VolumeService, type VolumeOptions } from './volumes.js';
import { WebBotAuth, type WebBotAuthOptions } from './web-bot-auth.js';
import { WebhookService, type WebhookOptions } from './webhooks.js';

export interface ResourcesOptions {
  /** Where secrets of the resource modules are kept. Defaults to a vault file in the data directory. */
  vault?: Vault;
  events?: EventBusOptions;
  webhooks?: WebhookOptions;
  batches?: BatchOptions;
  volumes?: VolumeOptions;
  extensions?: ExtensionOptions;
  certificates?: CertificateOptions;
  webBotAuth?: WebBotAuthOptions;
  sessionFiles?: SessionFileOptions;
  agentAccess?: AgentAccessOptions;
}

export interface ResourcesDeps {
  store: Store;
  engine: SessionEngine;
  apiKeys: ApiKeyService;
  maxConcurrentSessions: number;
}

function sessionPayload(session: ManagedSession, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { session_id: session.id, status: session.phase, tags: session.tags, ...extra };
}

/**
 * Everything around sessions that is not the session itself: the event bus,
 * webhooks, batches, volumes, session files, extensions, certificates, the
 * per-session network features, integrations and agent pairing. Built once
 * per platform and reachable from route handlers as `context.resources`.
 */
export class Resources {
  readonly events: EventBus;
  readonly secrets: SecretStore;
  readonly signer = new UrlSigner();
  readonly webhooks: WebhookService;
  readonly batches: BatchService;
  readonly volumes: VolumeService;
  readonly files: SessionFileService;
  readonly extensions: ExtensionService;
  readonly certificates: CertificateService;
  readonly webBotAuth: WebBotAuth;
  readonly network: SessionNetwork;
  readonly captcha: CaptchaWatch;
  readonly integrations: IntegrationService;
  readonly agentAccess: AgentAccessService;
  readonly maxConcurrentSessions: number;
  private stopped = false;

  constructor(deps: ResourcesDeps, options: ResourcesOptions = {}) {
    const { store, engine } = deps;
    const db = new Db(store.database, () => store.isClosed);
    this.maxConcurrentSessions = deps.maxConcurrentSessions;
    this.events = new EventBus(options.events);
    this.secrets = new SecretStore(store.paths.root, options.vault);
    this.webhooks = new WebhookService(db, this.secrets, this.events, options.webhooks);
    this.batches = new BatchService(db, engine, this.events, options.batches);
    this.volumes = new VolumeService(db, store.paths.volumes, options.volumes);
    this.files = new SessionFileService(store.paths.downloads, this.volumes, this.events, options.sessionFiles);
    this.extensions = new ExtensionService(db, path.join(store.paths.root, 'extensions'), options.extensions);
    this.certificates = new CertificateService(db, options.certificates);
    this.webBotAuth = new WebBotAuth(this.secrets, options.webBotAuth);
    this.network = new SessionNetwork({ certificates: this.certificates, webBotAuth: this.webBotAuth });
    this.captcha = new CaptchaWatch(this.events);
    this.integrations = new IntegrationService(db, this.secrets);
    this.agentAccess = new AgentAccessService(db, deps.apiKeys, store, this.events, options.agentAccess);

    engine.addHooks({
      onLaunching: (session, launch) => {
        this.publish('session.created', sessionPayload(session));
        const browser = session.config.browser ?? {};
        if (browser.volume) this.volumes.mount(session.id, browser.volume.id, browser.volume.read_only ?? false);
        launch.extraArgs.push(...this.extensions.launchArgs(session.id, browser.extensions ?? []));
      },
      onConfiguring: async (session) => {
        await this.network.attach(session);
        await this.files.attach(session);
        this.captcha.attach(session);
      },
      onReady: (session) => {
        this.publish('session.ready', sessionPayload(session));
      },
      onTerminated: (session, reason) => {
        this.volumes.unmount(session.id);
        this.extensions.release(session.id);
        this.captcha.release(session.id);
        if (session.error) this.publish('session.failed', sessionPayload(session, { reason, error: session.error }));
        this.publish('session.terminated', sessionPayload(session, { reason }));
      },
    });
  }

  /** Publishing never fails a session: a closed bus or a bad listener is ignored. */
  private publish(type: string, payload: Record<string, unknown>): void {
    if (this.stopped) return;
    try {
      this.events.publish(type, payload);
    } catch {
      // Nothing to do: events are notifications, not part of the session's contract.
    }
  }

  /** Resumes what a previous run left behind. `publicUrl` is where this platform is reachable. */
  async start(publicUrl: string): Promise<void> {
    this.webBotAuth.setDefaultAgent(publicUrl);
    this.batches.recover();
    this.agentAccess.recover();
    await Promise.all([this.volumes.recover(), this.extensions.recover(), this.files.recover()]);
    this.webhooks.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.batches.stop();
    await this.webhooks.stop();
    this.events.close();
  }
}
