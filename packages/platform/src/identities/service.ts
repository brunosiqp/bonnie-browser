import { SecretScope, generateTotp, parseOtpauthUri, type Vault } from '@bonnie/vault';
import type { InterventionRegistry } from '../agent/interventions.js';
import { flag, parseJson, text, textOrNull, type Db, type EventSink, type SqlRow } from '../automation/db.js';
import { PageDriver } from '../automation/page-driver.js';
import type { BrowserController } from '../engine/controller.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { ApiError } from '../errors.js';
import { SsrfError, type TargetPolicy } from '../resources/ssrf.js';
import type { SessionConfig } from '../schema/session-config.js';
import type { Store } from '../store/store.js';
import { newId, newSecret, nowIso, sha256 } from '../util/ids.js';
import { LoginExecutor, type ExternalSignal, type LoginOutcome, type ResolvedLogin } from './login-executor.js';
import {
  ensureIdentitySchema,
  type ApplicationRecord,
  type AuthFlowRecord,
  type Credential,
  type IdentityAuditRecord,
  type IdentityRecord,
  type IdentityStatus,
  type LoginConfig,
} from './model.js';
import { HttpOtpInbox, checkInboxUrl, type OtpInbox } from './otp-inbox.js';

export interface IdentityServiceOptions {
  db: Db;
  store: Store;
  engine: SessionEngine;
  vault: Vault;
  events: EventSink;
  interventions: InterventionRegistry;
  /** Named inboxes an auth flow can refer to with `otp_inbox.provider`. */
  otpInboxes?: Record<string, OtpInbox>;
  /** Addresses an `otp_inbox.url` may be on. Defaults to public https targets only. */
  otpInboxPolicy?: TargetPolicy;
}

export interface CreateIdentityInput {
  name?: string;
  source: string;
  credentials?: Credential[];
  metadata?: Record<string, unknown>;
  applicationName?: string;
  applicationDescription?: string;
  authFlowId?: string;
  applicationId?: string;
}

export interface AuthFlowInput {
  name: string;
  description?: string;
  is_recommended?: boolean;
  methods: string[];
  custom_fields?: Array<{ name: string }>;
  login?: LoginConfig;
}

export interface AuthenticationResult {
  identityId: string;
  sessionId: string;
  /** `pending` when a human or an external signal still has to act. */
  status: 'authenticated' | 'failed' | 'pending';
  method?: LoginOutcome['method'];
  error?: string;
}

interface LoadedCredentials {
  username?: string;
  password?: string;
  totp?: { secret: string; digits: number; period: number; algorithm: 'SHA1' | 'SHA256' | 'SHA512' };
  custom: Record<string, string>;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
}

interface DynamicLogin {
  identityId: string;
  outcome: LoginOutcome | null;
  settled: Promise<void>;
}

const credentialsKey = (id: string): string => `identity/${id}/credentials`;
const cookiesKey = (id: string): string => `identity/${id}/cookies`;

function parseSource(source: string): URL {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw ApiError.badRequest('source must be an absolute URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw ApiError.badRequest('source must be an http or https URL.');
  return url;
}

/** The host name secrets of an application may be typed on: its host without the port. */
function applicationHostname(application: ApplicationRecord): string {
  return application.host.replace(/:\d+$/, '');
}

/**
 * Resolves a URL of an auth flow against the application and refuses anything
 * that leaves the application's host: credentials are only ever sent there.
 */
function flowUrl(application: ApplicationRecord, value: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(value, application.url ?? `https://${application.host}`);
  } catch {
    throw ApiError.badRequest(`${field} is not a valid URL.`);
  }
  const web = url.protocol === 'http:' || url.protocol === 'https:';
  if (!web || url.host.toLowerCase() !== application.host.toLowerCase()) {
    throw ApiError.badRequest(`${field} must be on the host of the application (${application.host}).`);
  }
  return url;
}

function cookieBelongsTo(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.replace(/^\./, '').toLowerCase();
  const name = host.toLowerCase();
  return domain === name || name.endsWith(`.${domain}`) || domain.endsWith(`.${name}`);
}

/**
 * Applications, login flows and identities. Credentials and the captured
 * browser state live in the vault; the database only holds metadata. Every
 * use of an identity is written to the audit table.
 */
export class IdentityService {
  private readonly db: Db;
  private readonly store: Store;
  private readonly engine: SessionEngine;
  private readonly vault: Vault;
  private readonly events: EventSink;
  private readonly interventions: InterventionRegistry;
  private readonly otpInboxes: Map<string, OtpInbox>;
  private readonly otpInboxPolicy: TargetPolicy;

  private readonly scopes = new Map<string, SecretScope>();
  private readonly outcomes = new Map<string, Map<string, LoginOutcome>>();
  private readonly background = new Map<string, Promise<void>>();
  private readonly forced = new Set<string>();
  private readonly signals = new Map<string, Array<(signal: ExternalSignal) => void>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly dynamic = new Map<string, DynamicLogin>();

  constructor(options: IdentityServiceOptions) {
    this.db = options.db;
    this.store = options.store;
    this.engine = options.engine;
    this.vault = options.vault;
    this.events = options.events;
    this.interventions = options.interventions;
    this.otpInboxes = new Map(Object.entries(options.otpInboxes ?? {}));
    this.otpInboxPolicy = options.otpInboxPolicy ?? { allowPrivateTargets: false };
    ensureIdentitySchema(this.db);

    this.engine.addConfigResolver((config) => this.withIdentityProfile(config));
    this.engine.addHooks({
      onConfiguring: (session) => this.onSessionStarting(session, 'configuring'),
      onReady: (session) => this.onSessionStarting(session, 'ready'),
      onTerminating: (session) => this.onSessionEnding(session),
      onTerminated: (session) => {
        this.scopes.delete(session.id);
        this.outcomes.delete(session.id);
        this.background.delete(session.id);
        this.dynamic.delete(session.id);
      },
    });
  }

  registerOtpInbox(name: string, inbox: OtpInbox): void {
    this.otpInboxes.set(name, inbox);
  }

  /**
   * Secrets usable in a session. Text typed by agents and tasks resolves its
   * placeholders against this scope; everything they report is masked with it.
   */
  scopeFor(sessionId: string): SecretScope {
    let scope = this.scopes.get(sessionId);
    if (!scope) {
      scope = new SecretScope();
      this.scopes.set(sessionId, scope);
    }
    return scope;
  }

  // ------------------------------------------------------------ applications

  private toApplication(row: SqlRow): ApplicationRecord {
    return {
      id: text(row['id']),
      name: text(row['name']),
      url: textOrNull(row['url']),
      host: text(row['host']),
      description: textOrNull(row['description']),
      createdAt: text(row['created_at']),
      updatedAt: text(row['updated_at']),
    };
  }

  createApplication(input: { source: string; name?: string; description?: string }): ApplicationRecord {
    const url = parseSource(input.source);
    const id = newId();
    const now = nowIso();
    this.db.run(
      'INSERT INTO applications (id, name, url, host, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      input.name?.trim() || url.hostname,
      url.toString(),
      url.host,
      input.description ?? null,
      now,
      now,
    );
    return this.requireApplication(id);
  }

  getApplication(id: string): ApplicationRecord | undefined {
    const row = this.db.get('SELECT * FROM applications WHERE id = ?', id);
    return row ? this.toApplication(row) : undefined;
  }

  requireApplication(id: string): ApplicationRecord {
    const application = this.getApplication(id);
    if (!application) throw ApiError.notFound('Application not found.');
    return application;
  }

  listApplications(search?: string): ApplicationRecord[] {
    const all = this.db.all('SELECT * FROM applications ORDER BY created_at, id').map((row) => this.toApplication(row));
    const term = search?.trim().toLowerCase();
    if (!term) return all;
    return all.filter((item) => `${item.name} ${item.url ?? ''} ${item.description ?? ''}`.toLowerCase().includes(term));
  }

  applicationSummary(application: ApplicationRecord): { identityCount: number; authMethods: string[] } {
    const count = this.db.get('SELECT COUNT(*) AS n FROM identities WHERE application_id = ?', application.id);
    const methods = new Set<string>();
    for (const flow of this.listAuthFlows(application.id)) for (const method of flow.methods) methods.add(method);
    return { identityCount: Number(count?.['n'] ?? 0), authMethods: [...methods] };
  }

  async deleteApplication(id: string): Promise<void> {
    this.requireApplication(id);
    for (const identity of this.listIdentities(id)) await this.deleteIdentity(identity.id);
    this.db.run('DELETE FROM auth_flows WHERE application_id = ?', id);
    this.db.run('DELETE FROM connect_tokens WHERE application_id = ?', id);
    this.db.run('DELETE FROM applications WHERE id = ?', id);
  }

  // -------------------------------------------------------------- auth flows

  private toAuthFlow(row: SqlRow): AuthFlowRecord {
    return {
      id: text(row['id']),
      applicationId: text(row['application_id']),
      name: text(row['name']),
      description: textOrNull(row['description']),
      isRecommended: flag(row['is_recommended']),
      methods: parseJson<string[]>(row['methods'], []),
      customFields: parseJson<Array<{ name: string }>>(row['custom_fields'], []),
      login: parseJson<LoginConfig>(row['login'], {}),
      createdAt: text(row['created_at']),
      updatedAt: text(row['updated_at']),
    };
  }

  listAuthFlows(applicationId: string): AuthFlowRecord[] {
    return this.db
      .all('SELECT * FROM auth_flows WHERE application_id = ? ORDER BY created_at, id', applicationId)
      .map((row) => this.toAuthFlow(row));
  }

  getAuthFlow(applicationId: string, id: string): AuthFlowRecord | undefined {
    const row = this.db.get('SELECT * FROM auth_flows WHERE id = ? AND application_id = ?', id, applicationId);
    return row ? this.toAuthFlow(row) : undefined;
  }

  /** Rejects a login configuration that would take credentials or code polling somewhere it must not go. */
  private checkLogin(application: ApplicationRecord, login: LoginConfig | undefined): void {
    if (!login) return;
    if (login.login_url !== undefined) flowUrl(application, login.login_url, 'login.login_url');
    if (login.verify?.url !== undefined) flowUrl(application, login.verify.url, 'login.verify.url');
    if (login.otp_inbox?.url) {
      try {
        checkInboxUrl(login.otp_inbox.url, this.otpInboxPolicy);
      } catch (error) {
        if (!(error instanceof SsrfError)) throw error;
        throw ApiError.badRequest(`login.otp_inbox.url is not allowed: ${error.message}`);
      }
    }
  }

  createAuthFlow(applicationId: string, input: AuthFlowInput): AuthFlowRecord {
    this.checkLogin(this.requireApplication(applicationId), input.login);
    const id = newId();
    const now = nowIso();
    if (input.is_recommended) this.db.run('UPDATE auth_flows SET is_recommended = 0 WHERE application_id = ?', applicationId);
    this.db.run(
      `INSERT INTO auth_flows (id, application_id, name, description, is_recommended, methods, custom_fields, login, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      applicationId,
      input.name,
      input.description ?? null,
      input.is_recommended ? 1 : 0,
      JSON.stringify([...new Set(input.methods)]),
      JSON.stringify(input.custom_fields ?? []),
      JSON.stringify(input.login ?? {}),
      now,
      now,
    );
    return this.getAuthFlow(applicationId, id) as AuthFlowRecord;
  }

  updateAuthFlow(applicationId: string, id: string, patch: Partial<AuthFlowInput>): AuthFlowRecord {
    const flow = this.getAuthFlow(applicationId, id);
    if (!flow) throw ApiError.notFound('Auth flow not found.');
    this.checkLogin(this.requireApplication(applicationId), patch.login);
    if (patch.is_recommended) this.db.run('UPDATE auth_flows SET is_recommended = 0 WHERE application_id = ?', applicationId);
    this.db.run(
      `UPDATE auth_flows SET name = ?, description = ?, is_recommended = ?, methods = ?, custom_fields = ?, login = ?, updated_at = ? WHERE id = ?`,
      patch.name ?? flow.name,
      patch.description ?? flow.description,
      (patch.is_recommended ?? flow.isRecommended) ? 1 : 0,
      JSON.stringify(patch.methods ? [...new Set(patch.methods)] : flow.methods),
      JSON.stringify(patch.custom_fields ?? flow.customFields),
      JSON.stringify(patch.login ?? flow.login),
      nowIso(),
      id,
    );
    return this.getAuthFlow(applicationId, id) as AuthFlowRecord;
  }

  deleteAuthFlow(applicationId: string, id: string): void {
    if (!this.getAuthFlow(applicationId, id)) throw ApiError.notFound('Auth flow not found.');
    this.db.run('UPDATE identities SET auth_flow_id = NULL WHERE auth_flow_id = ?', id);
    this.db.run('DELETE FROM auth_flows WHERE id = ?', id);
  }

  // -------------------------------------------------------------- identities

  private toIdentity(row: SqlRow): IdentityRecord {
    return {
      id: text(row['id']),
      applicationId: text(row['application_id']),
      authFlowId: textOrNull(row['auth_flow_id']),
      name: text(row['name']),
      source: text(row['source']),
      status: text(row['status']) as IdentityStatus,
      metadata: parseJson<Record<string, unknown>>(row['metadata'], {}),
      credentialTypes: parseJson<string[]>(row['credential_types'], []),
      profileName: text(row['profile_name']),
      error: textOrNull(row['error']),
      lastAuthenticatedAt: textOrNull(row['last_authenticated_at']),
      createdAt: text(row['created_at']),
      updatedAt: text(row['updated_at']),
    };
  }

  getIdentity(id: string): IdentityRecord | undefined {
    const row = this.db.get('SELECT * FROM identities WHERE id = ?', id);
    return row ? this.toIdentity(row) : undefined;
  }

  requireIdentity(id: string): IdentityRecord {
    const identity = this.getIdentity(id);
    if (!identity) throw ApiError.notFound('Identity not found.');
    return identity;
  }

  listIdentities(applicationId: string, filter: { search?: string; metadata?: Record<string, string> } = {}): IdentityRecord[] {
    let items = this.db
      .all('SELECT * FROM identities WHERE application_id = ? ORDER BY created_at, id', applicationId)
      .map((row) => this.toIdentity(row));
    const term = filter.search?.trim().toLowerCase();
    if (term) items = items.filter((item) => item.name.toLowerCase().includes(term));
    for (const [key, value] of Object.entries(filter.metadata ?? {})) {
      items = items.filter((item) => String(item.metadata[key] ?? '') === value);
    }
    return items;
  }

  authFlowOf(identity: IdentityRecord): AuthFlowRecord | undefined {
    const flows = this.listAuthFlows(identity.applicationId);
    return (
      flows.find((flow) => flow.id === identity.authFlowId) ?? flows.find((flow) => flow.isRecommended) ?? flows[0]
    );
  }

  /** Creates the identity and stores its credentials in the vault. Validation is a separate step. */
  async createIdentity(input: CreateIdentityInput, actor: string | null = null): Promise<IdentityRecord> {
    const source = parseSource(input.source);
    let application: ApplicationRecord | undefined;
    if (input.applicationId) application = this.requireApplication(input.applicationId);
    else {
      const row = this.db.get('SELECT * FROM applications WHERE host = ? ORDER BY created_at LIMIT 1', source.host);
      application = row
        ? this.toApplication(row)
        : this.createApplication({ source: input.source, name: input.applicationName, description: input.applicationDescription });
    }
    if (input.authFlowId && !this.getAuthFlow(application.id, input.authFlowId)) {
      throw ApiError.badRequest('auth_flow_id does not belong to the application.');
    }
    const id = newId();
    const now = nowIso();
    const credentials = input.credentials ?? [];
    await this.storeCredentials(id, credentials);
    this.db.run(
      `INSERT INTO identities (id, application_id, auth_flow_id, name, source, status, metadata, credential_types, profile_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      id,
      application.id,
      input.authFlowId ?? null,
      input.name?.trim() || `${application.name} identity`,
      source.toString(),
      JSON.stringify(input.metadata ?? {}),
      JSON.stringify([...new Set(credentials.map((item) => item.type))]),
      `identity-${id}`,
      now,
      now,
    );
    this.audit(id, 'created', { actor });
    return this.requireIdentity(id);
  }

  async updateIdentity(
    id: string,
    patch: { name?: string; metadata?: Record<string, unknown>; credentials?: Credential[] },
    actor: string | null = null,
  ): Promise<IdentityRecord> {
    const identity = this.requireIdentity(id);
    if (patch.credentials) {
      await this.storeCredentials(id, patch.credentials);
      // New credentials invalidate the stored browser state.
      await this.vault.delete(cookiesKey(id)).catch(() => false);
      this.audit(id, 'credentials_updated', { actor });
    }
    this.db.run(
      'UPDATE identities SET name = ?, metadata = ?, credential_types = ?, status = ?, updated_at = ? WHERE id = ?',
      patch.name ?? identity.name,
      JSON.stringify(patch.metadata ?? identity.metadata),
      JSON.stringify(patch.credentials ? [...new Set(patch.credentials.map((item) => item.type))] : identity.credentialTypes),
      patch.credentials ? 'pending' : identity.status,
      nowIso(),
      id,
    );
    return this.requireIdentity(id);
  }

  async deleteIdentity(id: string, actor: string | null = null): Promise<void> {
    const identity = this.requireIdentity(id);
    await this.vault.open();
    await this.vault.delete(credentialsKey(id));
    await this.vault.delete(cookiesKey(id));
    if (!this.engine.isProfileLocked(identity.profileName)) {
      await this.engine.profiles.remove(identity.profileName).catch(() => undefined);
      this.store.deleteProfile(identity.profileName);
    }
    this.db.run('DELETE FROM identities WHERE id = ?', id);
    this.audit(id, 'deleted', { actor });
  }

  private setStatus(id: string, status: IdentityStatus, error: string | null): void {
    const now = nowIso();
    this.db.run(
      'UPDATE identities SET status = ?, error = ?, updated_at = ?, last_authenticated_at = COALESCE(?, last_authenticated_at) WHERE id = ?',
      status,
      error,
      now,
      status === 'validated' ? now : null,
      id,
    );
  }

  // ------------------------------------------------------------------- vault

  private async storeCredentials(id: string, credentials: Credential[]): Promise<void> {
    for (const credential of credentials) {
      if (credential.type === 'authenticator' && credential.secret.trim().toLowerCase().startsWith('otpauth://')) {
        try {
          parseOtpauthUri(credential.secret);
        } catch {
          throw ApiError.badRequest('The authenticator secret is not a valid otpauth URI.');
        }
      }
    }
    await this.vault.open();
    await this.vault.put(credentialsKey(id), JSON.stringify(credentials), { kind: 'identity-credentials', identityId: id });
  }

  private async loadCredentials(id: string): Promise<LoadedCredentials> {
    await this.vault.open();
    const raw = await this.vault.get(credentialsKey(id));
    const list = raw ? (JSON.parse(raw) as Credential[]) : [];
    const loaded: LoadedCredentials = { custom: {} };
    const setTotp = (secret: string): void => {
      if (secret.trim().toLowerCase().startsWith('otpauth://')) {
        const parsed = parseOtpauthUri(secret);
        loaded.totp = { secret: parsed.secret, digits: parsed.digits, period: parsed.period, algorithm: parsed.algorithm };
      } else {
        loaded.totp = { secret: secret.replace(/\s/g, ''), digits: 6, period: 30, algorithm: 'SHA1' };
      }
    };
    for (const credential of list) {
      if (credential.type === 'username_password') {
        loaded.username = credential.username;
        loaded.password = credential.password;
      } else if (credential.type === 'authenticator') {
        setTotp(credential.secret);
      } else {
        for (const item of credential.fields) {
          const key = item.name.toLowerCase();
          if (!item.value) continue;
          if (['username', 'email', 'user', 'login'].includes(key)) loaded.username ??= item.value;
          else if (key === 'password') loaded.password ??= item.value;
          else if (['totp_secret', 'authenticator_secret', 'otp_secret'].includes(key)) setTotp(item.value);
          else loaded.custom[item.name] = item.value;
        }
      }
    }
    return loaded;
  }

  // ------------------------------------------------------------------- audit

  private audit(identityId: string, action: string, detail: { actor?: string | null; sessionId?: string | null; [key: string]: unknown } = {}): void {
    const { actor, sessionId, ...rest } = detail;
    this.db.run(
      'INSERT INTO identity_audit (at, identity_id, session_id, actor, action, detail) VALUES (?, ?, ?, ?, ?, ?)',
      nowIso(),
      identityId,
      sessionId ?? null,
      actor ?? 'system',
      action,
      Object.keys(rest).length ? JSON.stringify(rest) : null,
    );
  }

  /** Who used the identity, when and in which session. Newest first. */
  listAudit(identityId: string, limit = 200): IdentityAuditRecord[] {
    return this.db
      .all('SELECT * FROM identity_audit WHERE identity_id = ? ORDER BY id DESC LIMIT ?', identityId, limit)
      .map((row) => ({
        id: Number(row['id']),
        at: text(row['at']),
        identityId: text(row['identity_id']),
        sessionId: textOrNull(row['session_id']),
        actor: textOrNull(row['actor']),
        action: text(row['action']),
        detail: parseJson<unknown>(row['detail'], null),
      }));
  }

  // --------------------------------------------------------- session wiring

  /** Sessions that carry an identity start from that identity's persistent profile. */
  private withIdentityProfile(config: SessionConfig): SessionConfig {
    const ids = config.identities ?? [];
    if (ids.length === 0) return config;
    const identities = ids.map((entry) => this.requireIdentity(entry.id));
    const first = identities[0] as IdentityRecord;
    if (config.browser?.profile?.name || this.engine.isProfileLocked(first.profileName)) return config;
    return { ...config, browser: { ...config.browser, profile: { name: first.profileName, persist: true } } };
  }

  private resolveLogin(identity: IdentityRecord, application: ApplicationRecord, credentials: LoadedCredentials): ResolvedLogin {
    const login = this.authFlowOf(identity)?.login ?? {};
    // Checked on every run as well: a flow stored before the rule existed gets no pass.
    const absolute = (value: string | undefined, field: string): string =>
      value === undefined ? identity.source : flowUrl(application, value, field).toString();
    return {
      mode: login.mode ?? (credentials.password ? 'steps' : 'manual'),
      loginUrl: absolute(login.login_url, 'login.login_url'),
      verifyUrl: absolute(login.verify?.url, 'login.verify.url'),
      verifySelector: login.verify?.selector,
      selectors: login.selectors ?? {},
      secondFactor: login.second_factor ?? 'auto',
      timeoutMs: login.timeout_ms ?? 20_000,
      manualFallback: login.manual_fallback ?? false,
    };
  }

  private inboxFor(identity: IdentityRecord): OtpInbox | undefined {
    const config = this.authFlowOf(identity)?.login.otp_inbox;
    if (!config) return undefined;
    if (config.provider) return this.otpInboxes.get(config.provider);
    if (config.url) return new HttpOtpInbox({ url: config.url, pattern: config.pattern, policy: this.otpInboxPolicy });
    return undefined;
  }

  private async buildExecutor(
    session: ManagedSession,
    controller: BrowserController,
    identity: IdentityRecord,
  ): Promise<{ executor: LoginExecutor; login: ResolvedLogin }> {
    const credentials = await this.loadCredentials(identity.id);
    const application = this.requireApplication(identity.applicationId);
    const login = this.resolveLogin(identity, application, credentials);
    // Secrets are bound to the application, whatever page the login starts on.
    const host = applicationHostname(application);
    const scope = this.scopeFor(session.id);
    const prefix = `identity_${identity.id.slice(0, 8)}`;
    if (credentials.username) scope.register({ name: `${prefix}_username`, value: credentials.username, domains: [host] });
    if (credentials.password) scope.register({ name: `${prefix}_password`, value: credentials.password, domains: [host] });
    for (const [name, value] of Object.entries(credentials.custom)) {
      const safe = name.replace(/[^A-Za-z0-9_.-]/g, '_');
      if (safe && value) scope.register({ name: `${prefix}_${safe}`, value, domains: [host] });
    }
    const totp = credentials.totp;
    const inbox = this.inboxFor(identity);
    const account = credentials.username ?? '';
    const executor = new LoginExecutor({
      driver: new PageDriver(controller, { scope }),
      login,
      usernameText: credentials.username ? `<secret>${prefix}_username</secret>` : undefined,
      passwordText: credentials.password ? `<secret>${prefix}_password</secret>` : undefined,
      totp: totp
        ? () => generateTotp(totp.secret, { digits: totp.digits, period: totp.period, algorithm: totp.algorithm })
        : undefined,
      inboxCode: inbox ? (since, timeoutMs) => inbox.fetchCode({ account, since, timeoutMs }) : undefined,
      waitForSignal: (reason, timeoutMs) => this.waitForSignal(identity, session.id, reason, timeoutMs),
      requestHuman: (reason) => {
        this.events.publish('identity.needs_attention', {
          identity_id: identity.id,
          session_id: session.id,
          reason: 'human_login_required',
          message: reason,
        });
        const { request, response } = this.interventions.request(
          session.id,
          { message: reason, inputType: 'confirm', source: 'login' },
          { tags: session.tags },
        );
        return {
          declined: new Promise<void>((resolve) => {
            response.then(
              (answer) => {
                if (answer === false) resolve();
              },
              () => undefined,
            );
          }),
          close: () => this.interventions.withdraw(session.id, request.requestId),
        };
      },
    });
    return { executor, login };
  }

  private waitForSignal(identity: IdentityRecord, sessionId: string, reason: string, timeoutMs: number): Promise<ExternalSignal> {
    this.events.publish('identity.needs_attention', { identity_id: identity.id, session_id: sessionId, reason });
    return new Promise<ExternalSignal>((resolve, reject) => {
      const waiters = this.signals.get(identity.id) ?? [];
      const timer = setTimeout(() => {
        this.signals.set(identity.id, (this.signals.get(identity.id) ?? []).filter((item) => item !== deliver));
        reject(new Error('No external signal arrived for the second factor in time.'));
      }, timeoutMs);
      timer.unref();
      const deliver = (signal: ExternalSignal): void => {
        clearTimeout(timer);
        resolve(signal);
      };
      waiters.push(deliver);
      this.signals.set(identity.id, waiters);
    });
  }

  /** Delivers an out-of-band signal (a code, or an approval) to a login that is waiting for it. */
  signal(identityId: string, signal: ExternalSignal): boolean {
    const waiters = this.signals.get(identityId) ?? [];
    this.signals.delete(identityId);
    for (const waiter of waiters) waiter(signal);
    return waiters.length > 0;
  }

  isWaitingForSignal(identityId: string): boolean {
    return (this.signals.get(identityId)?.length ?? 0) > 0;
  }

  private async exclusive<T>(identityId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(identityId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => undefined);
    this.locks.set(identityId, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(identityId) === tail) this.locks.delete(identityId);
    }
  }

  private async restoreCookies(controller: BrowserController, identity: IdentityRecord): Promise<void> {
    await this.vault.open();
    const raw = await this.vault.get(cookiesKey(identity.id));
    if (!raw) return;
    const now = Date.now() / 1000;
    const cookies = (JSON.parse(raw) as StoredCookie[]).filter((cookie) => cookie.expires === undefined || cookie.expires > now);
    if (cookies.length) await controller.client.send('Storage.setCookies', { cookies });
  }

  private async saveCookies(controller: BrowserController, identity: IdentityRecord): Promise<void> {
    const host = applicationHostname(this.requireApplication(identity.applicationId));
    const { cookies } = await controller.client.send<{ cookies: Array<Record<string, unknown>> }>('Storage.getCookies');
    const kept: StoredCookie[] = cookies
      .filter((cookie) => cookieBelongsTo(String(cookie['domain'] ?? ''), host))
      .map((cookie) => ({
        name: String(cookie['name']),
        value: String(cookie['value']),
        domain: String(cookie['domain']),
        path: String(cookie['path'] ?? '/'),
        secure: cookie['secure'] === true,
        httpOnly: cookie['httpOnly'] === true,
        ...(typeof cookie['sameSite'] === 'string' ? { sameSite: cookie['sameSite'] } : {}),
        ...(typeof cookie['expires'] === 'number' && cookie['expires'] > 0 ? { expires: cookie['expires'] } : {}),
      }));
    await this.vault.open();
    await this.vault.put(cookiesKey(identity.id), JSON.stringify(kept), { kind: 'identity-browser-state', identityId: identity.id });
  }

  /**
   * Makes the session authenticated as the identity: restores the stored
   * browser state, checks it is still logged in and logs in again otherwise.
   */
  async attach(
    session: ManagedSession,
    identityId: string,
    options: { force?: boolean; skipValidation?: boolean; actor?: string | null } = {},
  ): Promise<LoginOutcome> {
    return this.exclusive(identityId, async () => {
      const identity = this.requireIdentity(identityId);
      const controller = session.controller;
      if (!controller) throw new ApiError(400, 'The session is not running.');
      const record = (outcome: LoginOutcome): LoginOutcome => {
        const map = this.outcomes.get(session.id) ?? new Map<string, LoginOutcome>();
        map.set(identityId, outcome);
        this.outcomes.set(session.id, map);
        return outcome;
      };
      let outcome: LoginOutcome;
      try {
        if (!options.force) await this.restoreCookies(controller, identity);
        const { executor } = await this.buildExecutor(session, controller, identity);
        if (options.skipValidation) {
          this.audit(identity.id, 'attached', { actor: options.actor, sessionId: session.id, validated: false });
          return record({ status: 'authenticated', method: 'profile' });
        }
        if (!options.force && (await executor.isLoggedIn())) outcome = { status: 'authenticated', method: 'profile' };
        else outcome = await executor.login();
        if (outcome.status === 'authenticated') await this.saveCookies(controller, identity);
      } catch (error) {
        outcome = { status: 'failed', method: 'task', error: this.safeMessage(session.id, error) };
      }
      if (outcome.error) outcome.error = this.scopeFor(session.id).mask(outcome.error);
      if (outcome.status === 'authenticated') {
        this.setStatus(identity.id, 'validated', null);
        this.events.publish('identity.authenticated', { identity_id: identity.id, session_id: session.id, method: outcome.method });
      } else {
        this.setStatus(identity.id, 'failed', outcome.error ?? 'Authentication failed.');
        this.events.publish('identity.needs_attention', {
          identity_id: identity.id,
          session_id: session.id,
          reason: 'authentication_failed',
          message: outcome.error ?? 'Authentication failed.',
        });
      }
      this.audit(identity.id, outcome.status === 'authenticated' ? 'authenticated' : 'authentication_failed', {
        actor: options.actor ?? session.apiKeyId,
        sessionId: session.id,
        method: outcome.method,
        ...(outcome.error ? { error: outcome.error } : {}),
      });
      return record(outcome);
    });
  }

  private safeMessage(sessionId: string, error: unknown): string {
    return this.scopeFor(sessionId).mask(error instanceof Error ? error.message : String(error));
  }

  /** Logins that need a person (manual mode or fallback) run once the session is viewable. */
  private needsLiveView(identityId: string): boolean {
    const identity = this.getIdentity(identityId);
    if (!identity) return false;
    const login = this.authFlowOf(identity)?.login ?? {};
    const hasPassword = identity.credentialTypes.includes('username_password') || identity.credentialTypes.includes('custom');
    return (login.mode ?? (hasPassword ? 'steps' : 'manual')) === 'manual' || login.manual_fallback === true;
  }

  private async onSessionStarting(session: ManagedSession, phase: 'configuring' | 'ready'): Promise<void> {
    const ids = (session.config.identities ?? []).map((entry) => entry.id);
    if (ids.length === 0) return;
    const deferred = session.config.identity_async_auth === true || ids.some((id) => this.needsLiveView(id));
    if (deferred !== (phase === 'ready')) return;
    const work = (async () => {
      for (const id of ids) {
        const force = this.forced.delete(id);
        await this.attach(session, id, { force, skipValidation: session.config.identity_skip_validation === true && !force });
      }
    })();
    if (!deferred) return work;
    const tracked = work.catch(() => undefined);
    this.background.set(session.id, tracked);
  }

  private async onSessionEnding(session: ManagedSession): Promise<void> {
    const controller = session.controller;
    if (!controller) return;
    for (const [identityId, outcome] of this.outcomes.get(session.id) ?? []) {
      if (outcome.status !== 'authenticated') continue;
      const identity = this.getIdentity(identityId);
      if (identity) await this.saveCookies(controller, identity).catch(() => undefined);
    }
  }

  /** Result of the identity login in a session, once known. */
  outcomeOf(sessionId: string, identityId: string): LoginOutcome | undefined {
    return this.outcomes.get(sessionId)?.get(identityId);
  }

  /** Settles when a deferred login in the session finished. */
  whenSettled(sessionId: string): Promise<void> {
    return this.background.get(sessionId) ?? Promise.resolve();
  }

  /**
   * Validates the identity in a short-lived session. With `force` the stored
   * state is ignored and the login is done again. When a person has to act the
   * result is `pending` and the session stays up until the login completes.
   */
  async authenticate(
    identityId: string,
    options: { force?: boolean; actor?: string | null; wait?: boolean; async?: boolean } = {},
  ): Promise<AuthenticationResult> {
    this.requireIdentity(identityId);
    if (options.force) this.forced.add(identityId);
    let session: ManagedSession;
    try {
      session = await this.engine.create(
        {
          session: { recording: { active: false }, tags: ['bonnie:identity'], timeout: { max_duration: 15, idle_timeout: -1 } },
          browser: { headless: { active: true } },
          identities: [{ id: identityId }],
          ...(options.async ? { identity_async_auth: true } : {}),
        },
        { apiKeyId: options.actor ?? null },
      );
    } catch (error) {
      this.forced.delete(identityId);
      throw error;
    }
    const finish = async (): Promise<AuthenticationResult> => {
      await this.whenSettled(session.id);
      const outcome = this.outcomeOf(session.id, identityId);
      await this.engine.terminate(session.id, 'identity_validated');
      return {
        identityId,
        sessionId: session.id,
        status: outcome?.status ?? 'failed',
        method: outcome?.method,
        error: outcome?.error ?? (outcome ? undefined : 'The login did not run.'),
      };
    };
    if (this.background.has(session.id) && options.wait !== true) {
      void finish().catch(() => undefined);
      return { identityId, sessionId: session.id, status: 'pending' };
    }
    return finish();
  }

  /**
   * Recovery for a session that dropped to the login page in the middle of a
   * task: logs in again and returns to the page it was on. Returns true when
   * a login was performed.
   */
  async recoverSession(sessionId: string): Promise<boolean> {
    const session = this.engine.get(sessionId);
    const controller = session?.controller;
    if (!session || !controller) return false;
    for (const entry of session.config.identities ?? []) {
      const identity = this.getIdentity(entry.id);
      if (!identity) continue;
      const { executor } = await this.buildExecutor(session, controller, identity);
      if (!(await executor.looksLoggedOut())) continue;
      const outcome = await this.attach(session, identity.id, { force: true });
      this.audit(identity.id, 'recovered', { sessionId, success: outcome.status === 'authenticated' });
      if (outcome.status === 'authenticated') return true;
    }
    return false;
  }

  // ------------------------------------------------- login in a live session

  /**
   * Logs the identity in inside a session that is already running. The login
   * continues in the background; `dynamicLoginState` reports where it stands
   * and `signal` delivers a code or an approval it may be waiting for.
   */
  startDynamicLogin(sessionId: string, identityId: string, actor: string | null = null): void {
    const session = this.engine.requireReady(sessionId);
    this.requireIdentity(identityId);
    const current = this.dynamic.get(sessionId);
    if (current && !current.outcome) throw ApiError.conflict('A login is already in progress in this session.');
    const entry: DynamicLogin = { identityId, outcome: null, settled: Promise.resolve() };
    entry.settled = this.attach(session, identityId, { force: true, actor }).then(
      (outcome) => {
        entry.outcome = outcome;
      },
      (error: unknown) => {
        entry.outcome = { status: 'failed', method: 'task', error: this.safeMessage(sessionId, error) };
      },
    );
    this.dynamic.set(sessionId, entry);
  }

  dynamicLoginState(sessionId: string): { identityId: string; status: 'in_progress' | 'awaiting_input' | 'authenticated' | 'failed'; method?: LoginOutcome['method']; error?: string } | undefined {
    const entry = this.dynamic.get(sessionId);
    if (!entry) return undefined;
    if (!entry.outcome) {
      return { identityId: entry.identityId, status: this.isWaitingForSignal(entry.identityId) ? 'awaiting_input' : 'in_progress' };
    }
    return { identityId: entry.identityId, status: entry.outcome.status, method: entry.outcome.method, error: entry.outcome.error };
  }

  /** Waits (up to `timeoutMs`) for the login started in the session to finish. */
  async finishDynamicLogin(sessionId: string, timeoutMs = 60_000): Promise<ReturnType<IdentityService['dynamicLoginState']>> {
    const entry = this.dynamic.get(sessionId);
    if (!entry) return undefined;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      entry.settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return this.dynamicLoginState(sessionId);
  }

  // ---------------------------------------------------------- connect tokens

  /** Mints a link a person can open to connect their account without sharing the password. */
  createConnectToken(applicationId: string, callbackUrl: string): { token: string; expiresAt: string; tokenHash: string } {
    this.requireApplication(applicationId);
    let callback: URL;
    try {
      callback = new URL(callbackUrl);
    } catch {
      throw ApiError.badRequest('callbackUrl must be an absolute URL.');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname) || callback.hostname.endsWith('.localhost');
    if (callback.protocol !== 'https:' && !(callback.protocol === 'http:' && loopback)) {
      throw ApiError.badRequest('callbackUrl must use https (http is accepted for loopback addresses only).');
    }
    const token = newSecret('ct_');
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    this.db.run(
      'INSERT INTO connect_tokens (id, application_id, token_hash, callback_url, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      newId(),
      applicationId,
      tokenHash,
      callback.toString(),
      expiresAt,
      nowIso(),
    );
    return { token, expiresAt, tokenHash };
  }

  /** Looks a connect token up. Throws 404 for unknown, expired or used tokens. */
  resolveConnectToken(token: string): { id: string; application: ApplicationRecord; callbackUrl: string; identityId: string | null } {
    const row = this.db.get('SELECT * FROM connect_tokens WHERE token_hash = ?', sha256(token));
    if (!row || Date.parse(text(row['expires_at'])) < Date.now()) throw ApiError.notFound('The connect link is invalid or expired.');
    return {
      id: text(row['id']),
      application: this.requireApplication(text(row['application_id'])),
      callbackUrl: text(row['callback_url']),
      identityId: textOrNull(row['identity_id']),
    };
  }

  /**
   * Starts the browser session behind a connect link. The person logs in
   * through the live view; `completion` settles when the logged-in page is
   * detected and the identity has been stored.
   */
  async startConnectSession(token: string): Promise<{ session: ManagedSession; identity: IdentityRecord; completion: Promise<LoginOutcome> }> {
    const connect = this.resolveConnectToken(token);
    if (connect.identityId) throw ApiError.conflict('The connect link was already used.');
    const source = connect.application.url ?? `https://${connect.application.host}`;
    const identity = await this.createIdentity({ source, applicationId: connect.application.id, name: `${connect.application.name} (connected)` });
    this.db.run('UPDATE connect_tokens SET identity_id = ?, used_at = ? WHERE id = ?', identity.id, nowIso(), connect.id);
    const session = await this.engine.create({
      session: { recording: { active: false }, tags: ['bonnie:connect'], timeout: { max_duration: 30, idle_timeout: -1 } },
      identities: [{ id: identity.id }],
    });
    const completion = this.whenSettled(session.id).then(async () => {
      const outcome = this.outcomeOf(session.id, identity.id) ?? { status: 'failed' as const, method: 'mixed' as const, error: 'The login did not run.' };
      await this.engine.terminate(session.id, 'identity_connected');
      return outcome;
    });
    completion.catch(() => undefined);
    return { session, identity, completion };
  }
}

