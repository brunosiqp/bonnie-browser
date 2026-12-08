import { HttpClient, type ClientOptions, type RequestOptions } from './core.js';
import { Applications, Identities } from './resources/identity.js';
import {
  Actions,
  AgentAccess,
  BatchSessions,
  Billing,
  Certificates,
  Events,
  Extensions,
  Integrations,
  Volumes,
  Webhooks,
} from './resources/platform.js';
import { Sessions } from './resources/sessions.js';
import { Tasks } from './resources/tasks.js';
import { Profiles, Tools } from './resources/tools.js';

/**
 * Client of the Bonnie platform API.
 *
 * ```ts
 * const bonnie = new Bonnie({ apiKey: '...' });
 * const session = await bonnie.sessions.create();
 * console.log(session.cdp_url, session.live_view_url);
 * await bonnie.sessions.delete(session.id);
 * ```
 */
export class Bonnie {
  readonly sessions: Sessions;
  readonly profiles: Profiles;
  readonly tools: Tools;
  readonly tasks: Tasks;
  readonly applications: Applications;
  readonly identities: Identities;
  readonly webhooks: Webhooks;
  readonly events: Events;
  readonly batchSessions: BatchSessions;
  readonly volumes: Volumes;
  readonly extensions: Extensions;
  readonly certificates: Certificates;
  readonly integrations: Integrations;
  readonly billing: Billing;
  readonly agentAccess: AgentAccess;
  readonly actions: Actions;
  /** The HTTP layer, for routes this client does not wrap yet. */
  readonly http: HttpClient;

  constructor(options: ClientOptions = {}) {
    const http = new HttpClient(options);
    this.http = http;
    this.sessions = new Sessions(http);
    this.profiles = new Profiles(http);
    this.tools = new Tools(http);
    this.tasks = new Tasks(http);
    this.applications = new Applications(http);
    this.identities = new Identities(http);
    this.webhooks = new Webhooks(http);
    this.events = new Events(http);
    this.batchSessions = new BatchSessions(http);
    this.volumes = new Volumes(http);
    this.extensions = new Extensions(http);
    this.certificates = new Certificates(http);
    this.integrations = new Integrations(http);
    this.billing = new Billing(http);
    this.agentAccess = new AgentAccess(http);
    this.actions = new Actions(http);
  }

  get apiKey(): string | undefined {
    return this.http.apiKey;
  }

  get baseURL(): string {
    return this.http.baseURL;
  }

  /** Liveness probe. Needs no API key. */
  health(options?: RequestOptions): Promise<{ status: string; version: string }> {
    return this.http.get('/health', { options });
  }

  /** OpenAPI description served by the platform. */
  openapi(options?: RequestOptions): Promise<Record<string, unknown>> {
    return this.http.get('/v1/openapi.json', { options });
  }
}
