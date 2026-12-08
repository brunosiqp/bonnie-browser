import { Resource, path, type HttpClient, type RequestOptions } from '../core.js';
import type {
  Application,
  AuthFlow,
  AuthFlowParams,
  Identity,
  IdentityCreateParams,
  IdentityUpdateParams,
  Json,
} from '../types.js';

export class ApplicationAuthFlows extends Resource {
  async list(applicationId: string, options?: RequestOptions): Promise<AuthFlow[]> {
    const body = await this.http.get<{ auth_flows?: AuthFlow[] }>(path`/v1/applications/${applicationId}/auth-flows`, {
      options,
    });
    return body?.auth_flows ?? [];
  }

  create(applicationId: string, params: AuthFlowParams, options?: RequestOptions): Promise<AuthFlow> {
    return this.http.post(path`/v1/applications/${applicationId}/auth-flows`, { body: params, options });
  }

  update(
    applicationId: string,
    authFlowId: string,
    params: Partial<AuthFlowParams>,
    options?: RequestOptions,
  ): Promise<AuthFlow> {
    return this.http.patch(path`/v1/applications/${applicationId}/auth-flows/${authFlowId}`, { body: params, options });
  }

  delete(applicationId: string, authFlowId: string, options?: RequestOptions): Promise<{ success: boolean }> {
    return this.http.delete(path`/v1/applications/${applicationId}/auth-flows/${authFlowId}`, { options });
  }
}

/** Applications: the sites identities sign in to. */
export class Applications extends Resource {
  readonly authFlows: ApplicationAuthFlows;

  constructor(http: HttpClient) {
    super(http);
    this.authFlows = new ApplicationAuthFlows(http);
  }

  create(params: { source: string; name?: string; description?: string }, options?: RequestOptions): Promise<Application> {
    return this.http.post('/v1/applications', { body: params, options });
  }

  async list(params: { search?: string } = {}, options?: RequestOptions): Promise<Application[]> {
    const body = await this.http.get<{ applications?: Application[] }>('/v1/applications', { query: params, options });
    return body?.applications ?? [];
  }

  retrieve(applicationId: string, options?: RequestOptions): Promise<Application> {
    return this.http.get(path`/v1/applications/${applicationId}`, { options });
  }

  delete(applicationId: string, options?: RequestOptions): Promise<{ success: boolean }> {
    return this.http.delete(path`/v1/applications/${applicationId}`, { options });
  }

  /** Identities stored for an application. `metadata` filters by exact metadata values. */
  async identities(
    applicationId: string,
    params: { search?: string; metadata?: Json } = {},
    options?: RequestOptions,
  ): Promise<Identity[]> {
    const body = await this.http.get<{ identities?: Identity[] }>(path`/v1/applications/${applicationId}/identities`, {
      query: { search: params.search, metadata: params.metadata ? JSON.stringify(params.metadata) : undefined },
      options,
    });
    return body?.identities ?? [];
  }

  /** Mints a one-time token for the hosted page where a person enters credentials. */
  createToken(
    applicationId: string,
    params: { callbackUrl: string },
    options?: RequestOptions,
  ): Promise<{ token: string; expiresAt: string; tokenHash: string }> {
    return this.http.post(path`/v1/applications/${applicationId}/tokens`, { body: params, options });
  }
}

/** Interactive sign-in that discovers the login steps of a site inside a session. */
export class DynamicIdentities extends Resource {
  start(sessionId: string, params: { url: string; host: string }, options?: RequestOptions): Promise<Json> {
    return this.http.post(path`/v1/identities/dynamic/start/${sessionId}`, { body: params, options });
  }

  state(sessionId: string, options?: RequestOptions): Promise<Json> {
    return this.http.get(path`/v1/identities/dynamic/state/${sessionId}`, { options });
  }

  /** Answers the current step: a form (`option_index` + `values`) or a decision (`choice`). */
  resolve(
    sessionId: string,
    params: { option_index: number; values: Record<string, string> } | { choice: string },
    options?: RequestOptions,
  ): Promise<Json> {
    return this.http.post(path`/v1/identities/dynamic/resolve/${sessionId}`, { body: params, options });
  }

  finalize(
    sessionId: string,
    params: { identity_name?: string; profile_name?: string } = {},
    options?: RequestOptions,
  ): Promise<{ identityId: string; profileName: string; automatable: boolean; nonAutomatableReasons: string[] }> {
    return this.http.post(path`/v1/identities/dynamic/finalize/${sessionId}`, { body: params, options });
  }
}

/** Identities: stored credentials that sessions and tasks can sign in with. */
export class Identities extends Resource {
  readonly dynamic: DynamicIdentities;

  constructor(http: HttpClient) {
    super(http);
    this.dynamic = new DynamicIdentities(http);
  }

  create(params: IdentityCreateParams, options?: RequestOptions): Promise<Identity> {
    const { validateAsync, ...body } = params;
    return this.http.post('/v1/identities', { body, query: { validateAsync }, options });
  }

  retrieve(identityId: string, options?: RequestOptions): Promise<Identity> {
    return this.http.get(path`/v1/identities/${identityId}`, { options });
  }

  update(identityId: string, params: IdentityUpdateParams, options?: RequestOptions): Promise<Identity> {
    return this.http.put(path`/v1/identities/${identityId}`, { body: params, options });
  }

  delete(identityId: string, options?: RequestOptions): Promise<{ message?: string }> {
    return this.http.delete(path`/v1/identities/${identityId}`, { options });
  }

  /** Signs the identity in again, refreshing its stored browser state. */
  reauthenticate(identityId: string, params: { sync?: boolean } = {}, options?: RequestOptions): Promise<Json> {
    return this.http.post(path`/v1/identities/${identityId}/reauthenticate`, { body: params, options });
  }

  /**
   * Identities of one application, or of every application when
   * `applicationId` is omitted. The API lists identities per application, so
   * the unfiltered form makes one call per application.
   */
  async list(
    params: { applicationId?: string } = {},
    options?: RequestOptions,
  ): Promise<Array<Identity & { application_id: string; application_name?: string }>> {
    const applications = new Applications(this.http);
    const targets: Array<{ id: string; name?: string }> = params.applicationId
      ? [{ id: params.applicationId }]
      : await applications.list({}, options);
    const out: Array<Identity & { application_id: string; application_name?: string }> = [];
    for (const application of targets) {
      for (const identity of await applications.identities(application.id, {}, options)) {
        out.push({
          ...identity,
          application_id: application.id,
          ...(application.name ? { application_name: application.name } : {}),
        });
      }
    }
    return out;
  }
}
