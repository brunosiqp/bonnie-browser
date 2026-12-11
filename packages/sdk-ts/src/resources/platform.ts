import { Resource, path, unwrap, type FileInput, type HttpClient, type RequestOptions } from '../core.js';
import type {
  Batch,
  BatchCreateParams,
  BatchListParams,
  BillingParams,
  Certificate,
  Counted,
  Cursored,
  Extension,
  Integration,
  IntegrationCreateParams,
  Json,
  Pagination,
  SiteAction,
  SiteActionRunParams,
  StatusResult,
  Volume,
  VolumeFile,
  Webhook,
  WebhookCreateParams,
  WebhookDelivery,
  WebhookEventType,
  WebhookEventsParams,
  WebhookUpdateParams,
} from '../types.js';

/** Webhooks: signed HTTP callbacks for platform events. */
export class Webhooks extends Resource {
  /** Registers an endpoint. The answer carries the signing `secret`; store it, it is not shown again. */
  create(params: WebhookCreateParams, options?: RequestOptions): Promise<Webhook> {
    return this.http.post('/v1/webhooks', { body: params, options });
  }

  async list(options?: RequestOptions): Promise<Webhook[]> {
    const body = await this.http.get<{ webhooks?: Webhook[] }>('/v1/webhooks', { options });
    return body?.webhooks ?? [];
  }

  retrieve(id: string, options?: RequestOptions): Promise<Webhook> {
    return this.http.get(path`/v1/webhooks/${id}`, { options });
  }

  update(id: string, params: WebhookUpdateParams, options?: RequestOptions): Promise<Webhook> {
    return this.http.patch(path`/v1/webhooks/${id}`, { body: params, options });
  }

  delete(id: string, options?: RequestOptions): Promise<{ ok: boolean }> {
    return this.http.delete(path`/v1/webhooks/${id}`, { options });
  }

  /** Replaces the signing secret and returns the new one. */
  rotateSecret(id: string, options?: RequestOptions): Promise<Webhook> {
    return this.http.post(path`/v1/webhooks/${id}/rotate-secret`, { options });
  }

  /** Sends a sample event of the given type to the endpoint. */
  test(
    id: string,
    params: { event_type: WebhookEventType },
    options?: RequestOptions,
  ): Promise<{ external_event_id: string; event_type: WebhookEventType }> {
    return this.http.post(path`/v1/webhooks/${id}/test`, { body: params, options });
  }

  /** Delivery attempts of a webhook. */
  events(
    id: string,
    params: WebhookEventsParams = {},
    options?: RequestOptions,
  ): Promise<{ events: WebhookDelivery[]; [key: string]: unknown }> {
    return this.http.get(path`/v1/webhooks/${id}/events`, { query: { ...params }, options });
  }
}

/** Named signals for coordinating automations. */
export class Events extends Resource {
  /** Publishes an event; calls waiting for it receive `data`. */
  async signal(eventName: string, data: Json, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.post(path`/v1/events/${eventName}`, { body: { data }, options }));
  }

  /** Blocks until the event is published or `timeoutMs` elapses, then returns its data. */
  async wait(eventName: string, params: { timeoutMs?: number } = {}, options?: RequestOptions): Promise<Json> {
    // The server holds the request open, so the transport timeout must outlast it.
    const timeout = options?.timeout ?? (params.timeoutMs !== undefined ? params.timeoutMs + 10_000 : undefined);
    return unwrap(
      await this.http.post(path`/v1/events/${eventName}/wait`, {
        body: params,
        options: { ...options, ...(timeout !== undefined ? { timeout } : {}) },
      }),
    );
  }
}

/** Batches: many sessions created from one configuration. */
export class BatchSessions extends Resource {
  async create(params: BatchCreateParams, options?: RequestOptions): Promise<Batch> {
    return unwrap(await this.http.post('/v1/batch-sessions', { body: params, options }));
  }

  async list(params: BatchListParams = {}, options?: RequestOptions): Promise<{ batches: Batch[]; pagination: Pagination }> {
    return unwrap(await this.http.get('/v1/batch-sessions', { query: { ...params }, options }));
  }

  async retrieve(batchId: string, options?: RequestOptions): Promise<Batch> {
    return unwrap(await this.http.get(path`/v1/batch-sessions/${batchId}`, { options }));
  }

  /** Cancels the sessions of the batch that have not started yet. */
  async cancel(batchId: string, options?: RequestOptions): Promise<Batch> {
    return unwrap(await this.http.patch(path`/v1/batch-sessions/${batchId}`, { body: { status: 'cancelled' }, options }));
  }

  /** Ends every session of the batch and removes it. */
  async delete(batchId: string, options?: RequestOptions): Promise<Json> {
    return unwrap(await this.http.delete(path`/v1/batch-sessions/${batchId}`, { options }));
  }

  async retry(
    batchId: string,
    params: { retry_failed_only?: boolean; max_retries?: number } = {},
    options?: RequestOptions,
  ): Promise<Batch> {
    return unwrap(await this.http.post(path`/v1/batch-sessions/${batchId}/retry`, { body: params, options }));
  }
}

export class VolumeFiles extends Resource {
  async list(
    volumeId: string,
    params: { path?: string; recursive?: boolean; cursor?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<Cursored<VolumeFile>> {
    return unwrap(await this.http.get(path`/v1/volumes/${volumeId}/files`, { query: params, options }));
  }

  /** Uploads a file to `path` inside the volume. */
  async upload(
    volumeId: string,
    file: FileInput,
    params: { path?: string; overwrite?: boolean } = {},
    options?: RequestOptions,
  ): Promise<VolumeFile> {
    return unwrap(
      await this.http.post(path`/v1/volumes/${volumeId}/files`, {
        form: { file, path: params.path, overwrite: params.overwrite },
        options,
      }),
    );
  }

  /** Deletes one file (`path`) or everything under a `prefix`. */
  async delete(
    volumeId: string,
    params: { path?: string; prefix?: string; recursive?: boolean },
    options?: RequestOptions,
  ): Promise<{ status: string; deleted_count?: number }> {
    return unwrap(await this.http.delete(path`/v1/volumes/${volumeId}/files`, { query: params, options }));
  }

  /** URL a client can `PUT` a large file to directly. */
  async uploadUrl(
    volumeId: string,
    params: { path: string; content_type?: string; size?: number },
    options?: RequestOptions,
  ): Promise<{ signed_url: string; method: string; headers?: Record<string, string>; expires_in?: number }> {
    return unwrap(await this.http.post(path`/v1/volumes/${volumeId}/files/upload-url`, { body: params, options }));
  }

  async stat(volumeId: string, filePath: string, options?: RequestOptions): Promise<VolumeFile> {
    return unwrap(await this.http.get(path`/v1/volumes/${volumeId}/files/stat`, { query: { path: filePath }, options }));
  }

  /** URL the file can be downloaded from. */
  async downloadUrl(
    volumeId: string,
    filePath: string,
    options?: RequestOptions,
  ): Promise<{ signed_url: string; expires_in?: number; size?: number; content_type?: string }> {
    return unwrap(
      await this.http.get(path`/v1/volumes/${volumeId}/files/download`, {
        query: { path: filePath, redirect: false },
        options,
      }),
    );
  }

  /** Path names under a prefix, without metadata. */
  async paths(
    volumeId: string,
    params: { prefix?: string; cursor?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<Cursored<string>> {
    return unwrap(await this.http.get(path`/v1/volumes/${volumeId}/paths`, { query: params, options }));
  }

  async createDirectory(volumeId: string, directory: string, options?: RequestOptions): Promise<{ path: string; type: string }> {
    return unwrap(await this.http.post(path`/v1/volumes/${volumeId}/directories`, { body: { path: directory }, options }));
  }
}

/** Volumes: file storage that sessions can mount. */
export class Volumes extends Resource {
  readonly files: VolumeFiles;

  constructor(http: HttpClient) {
    super(http);
    this.files = new VolumeFiles(http);
  }

  async create(params: { name: string }, options?: RequestOptions): Promise<Volume> {
    return unwrap(await this.http.post('/v1/volumes', { body: params, options }));
  }

  async list(params: { include_deleted?: boolean; state?: string } = {}, options?: RequestOptions): Promise<Counted<Volume>> {
    return unwrap(await this.http.get('/v1/volumes', { query: params, options }));
  }

  async retrieve(volumeId: string, options?: RequestOptions): Promise<Volume> {
    return unwrap(await this.http.get(path`/v1/volumes/${volumeId}`, { options }));
  }

  async retrieveByName(name: string, options?: RequestOptions): Promise<Volume> {
    return unwrap(await this.http.get(path`/v1/volumes/by-name/${name}`, { options }));
  }

  async delete(volumeId: string, options?: RequestOptions): Promise<{ id: string; status: string }> {
    return unwrap(await this.http.delete(path`/v1/volumes/${volumeId}`, { options }));
  }
}

/** Browser extensions that sessions can load. */
export class Extensions extends Resource {
  /** Uploads a packed extension (zip). */
  async upload(params: { name: string; file: FileInput }, options?: RequestOptions): Promise<Extension> {
    return unwrap(await this.http.post('/v1/extensions', { form: { name: params.name, file: params.file }, options }));
  }

  async list(options?: RequestOptions): Promise<Extension[]> {
    const data = unwrap<Extension[] | { items?: Extension[] }>(await this.http.get('/v1/extensions', { options }));
    return Array.isArray(data) ? data : (data?.items ?? []);
  }

  async retrieve(id: string, options?: RequestOptions): Promise<Extension> {
    return unwrap(await this.http.get(path`/v1/extensions/${id}`, { options }));
  }

  async delete(id: string, options?: RequestOptions): Promise<StatusResult> {
    // Some servers answer with the envelope nested twice.
    return unwrap(unwrap(await this.http.delete(path`/v1/extensions/${id}`, { options })));
  }
}

/** Certificates trusted by the browsers of new sessions. */
export class Certificates extends Resource {
  async upload(params: { name: string; file: FileInput; description?: string }, options?: RequestOptions): Promise<Certificate> {
    return unwrap(
      await this.http.post('/v1/certificates', {
        form: { name: params.name, file: params.file, description: params.description },
        options,
      }),
    );
  }

  async list(options?: RequestOptions): Promise<Certificate[]> {
    const data = unwrap<Certificate[] | { items?: Certificate[] }>(await this.http.get('/v1/certificates', { options }));
    return Array.isArray(data) ? data : (data?.items ?? []);
  }

  async delete(name: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.delete(path`/v1/certificates/${name}`, { options }));
  }
}

/** Connections to external secret stores. */
export class Integrations extends Resource {
  async create(params: IntegrationCreateParams, options?: RequestOptions): Promise<Integration> {
    const data = unwrap<{ integration?: Integration }>(await this.http.post('/v1/integrations', { body: params, options }));
    return data?.integration ?? (data as Integration);
  }

  async list(options?: RequestOptions): Promise<Integration[]> {
    const data = unwrap<{ integrations?: Integration[] }>(await this.http.get('/v1/integrations', { options }));
    return data?.integrations ?? [];
  }

  async delete(integrationId: string, options?: RequestOptions): Promise<Json> {
    const data = unwrap<{ integration?: Json }>(await this.http.delete(path`/v1/integrations/${integrationId}`, { options }));
    return data?.integration ?? (data as Json);
  }
}

export class Billing extends Resource {
  /** Usage totals. A local platform reports usage without charging for it. */
  retrieve(params: BillingParams = {}, options?: RequestOptions): Promise<{ data: Json; usage?: Json }> {
    return this.http.get('/v1/billing', { query: { ...params }, options });
  }
}

/** Self-service access for autonomous agents: solve a challenge, receive an API key. */
export class AgentAccess extends Resource {
  /** Describes the flow. Needs no API key. */
  describe(options?: RequestOptions): Promise<Json> {
    return this.http.get('/v1/agent-access', { options });
  }

  challenge(options?: RequestOptions): Promise<Json> {
    return this.http.get('/v1/agent-access/challenge', { options });
  }

  appendix(appendixRef: string, options?: RequestOptions): Promise<Json> {
    return this.http.get(path`/v1/agent-access/appendix/${appendixRef}`, { options });
  }

  /** Submits the answer to a challenge. */
  submit(
    params: { token: string; answer: string; identity_provider?: string; identity_token?: string; identity_audience?: string },
    options?: RequestOptions,
  ): Promise<Json> {
    return this.http.post('/v1/agent-access', { body: params, options });
  }
}

/** Ready-made actions for specific sites. */
export class Actions extends Resource {
  /** Actions available, optionally only those of one site (a host name such as `example.com`). */
  async list(params: { site?: string } = {}, options?: RequestOptions): Promise<SiteAction[]> {
    const data = unwrap<SiteAction[] | { items?: SiteAction[]; actions?: SiteAction[] }>(
      await this.http.get('/v1/site-actions', { query: { host: params.site }, options }),
    );
    if (Array.isArray(data)) return data;
    return data?.items ?? data?.actions ?? [];
  }

  async retrieve(actionId: string, options?: RequestOptions): Promise<SiteAction> {
    return unwrap(await this.http.get(path`/v1/site-actions/${actionId}`, { options }));
  }

  /** Runs an action in a session that is already on the site of the action, and returns the run. */
  async run(actionId: string, params: SiteActionRunParams, options?: RequestOptions): Promise<Json> {
    return unwrap(
      await this.http.post(path`/v1/site-actions/${actionId}/run`, {
        query: { sessionId: params.session_id },
        body: { params: params.params ?? {} },
        options,
      }),
    );
  }
}
