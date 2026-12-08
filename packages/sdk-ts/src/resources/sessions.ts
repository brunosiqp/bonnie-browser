import { Resource, path, unwrap, type BinaryResponse, type FileInput, type HttpClient, type RequestOptions } from '../core.js';
import { BonnieError } from '../errors.js';
import type {
  AsyncSessionCreated,
  AsyncSessionStatus,
  ClickParams,
  Counted,
  CreateTokensParams,
  DragAndDropParams,
  HumanInterventionResponse,
  Json,
  PointParams,
  Recording,
  ScrollParams,
  SessionConfig,
  SessionCreated,
  SessionDetail,
  SessionFilter,
  SessionHistory,
  SessionHistoryParams,
  SessionListParams,
  SessionPage,
  SessionPageInfo,
  SessionStatusItem,
  SessionTokenMetadata,
  StatusResult,
  TokensCreated,
  UploadResult,
} from '../types.js';

export class SessionTags extends Resource {
  /** Tags of a session; an empty list when it has none. */
  async get(sessionId: string, options?: RequestOptions): Promise<string[]> {
    const body = await this.http.get<{ tags: string[] | null }>(path`/v1/sessions/${sessionId}/tags`, { options });
    return body?.tags ?? [];
  }

  /** Replaces all tags of a session. */
  set(sessionId: string, tags: string[], options?: RequestOptions): Promise<{ success: boolean; message?: string }> {
    return this.http.put(path`/v1/sessions/${sessionId}/tags`, { body: { tags }, options });
  }

  /** Removes all tags of a session. */
  clear(sessionId: string, options?: RequestOptions): Promise<{ success: boolean; message?: string }> {
    return this.http.delete(path`/v1/sessions/${sessionId}/tags`, { options });
  }
}

export class SessionTokens extends Resource {
  /** Mints session tokens. Without `scopes`, one token per scope is minted. */
  async create(sessionId: string, params: CreateTokensParams = {}, options?: RequestOptions): Promise<TokensCreated> {
    return unwrap(await this.http.post(path`/v1/sessions/${sessionId}/tokens`, { body: params, options }));
  }

  /** Lists the tokens of a session that are still valid. Secrets are never returned again. */
  async list(sessionId: string, options?: RequestOptions): Promise<SessionTokenMetadata[]> {
    const data = unwrap<{ tokens: SessionTokenMetadata[] }>(
      await this.http.get(path`/v1/sessions/${sessionId}/tokens`, { options }),
    );
    return data?.tokens ?? [];
  }

  async retrieve(sessionId: string, tokenId: string, options?: RequestOptions): Promise<SessionTokenMetadata> {
    return unwrap(await this.http.get(path`/v1/sessions/${sessionId}/tokens/${tokenId}`, { options }));
  }

  /** Revokes a token; connections opened with it are closed. */
  async revoke(sessionId: string, tokenId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.delete(path`/v1/sessions/${sessionId}/tokens/${tokenId}`, { options }));
  }
}

export class SessionUploads extends Resource {
  /** Uploads a file into the session so that pages can pick it in a file chooser. */
  async create(
    sessionId: string,
    file: FileInput,
    params: { extract?: boolean } = {},
    options?: RequestOptions,
  ): Promise<UploadResult> {
    return unwrap(
      await this.http.post(path`/v1/sessions/${sessionId}/uploads`, {
        form: { file },
        query: { extract: params.extract },
        options,
      }),
    );
  }
}

export class SessionDownloads extends Resource {
  /** Lists the files the browser downloaded during the session. */
  async list(sessionId: string, options?: RequestOptions): Promise<Counted<Json>> {
    return unwrap(await this.http.get(path`/v1/sessions/${sessionId}/downloads`, { options }));
  }
}

export class SessionRecordings extends Resource {
  async list(sessionId: string, options?: RequestOptions): Promise<Counted<Recording>> {
    return unwrap(await this.http.get(path`/v1/sessions/${sessionId}/recordings`, { options }));
  }

  async pause(sessionId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.post(path`/v1/sessions/${sessionId}/recordings/pause`, { options }));
  }

  async resume(sessionId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.post(path`/v1/sessions/${sessionId}/recordings/resume`, { options }));
  }

  /**
   * Downloads the primary recording. `artifact` selects the video (default)
   * or one of its side files.
   */
  fetchPrimary(
    sessionId: string,
    params: { artifact?: 'video' | 'timings' | 'console' | 'har' } = {},
    options?: RequestOptions,
  ): Promise<BinaryResponse> {
    return this.http.get(path`/v1/sessions/${sessionId}/recordings/primary/fetch`, {
      query: { artifact: params.artifact },
      as: 'binary',
      options,
    });
  }

  async delete(sessionId: string, recordingId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.delete(path`/v1/sessions/${sessionId}/recordings/${recordingId}`, { options }));
  }
}

export class SessionMouse extends Resource {
  /** Clicks at coordinates, or on the element matching a CSS selector. */
  click(sessionId: string, params: ClickParams, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/mouse/click`, { body: params, options });
  }
  doubleClick(sessionId: string, params: PointParams, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/mouse/doubleClick`, { body: params, options });
  }
  down(sessionId: string, params: PointParams, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/mouse/down`, { body: params, options });
  }
  up(sessionId: string, params: PointParams, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/mouse/up`, { body: params, options });
  }
  move(sessionId: string, params: { x: number; y: number }, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/mouse/move`, { body: params, options });
  }
  dragAndDrop(sessionId: string, params: DragAndDropParams, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/drag-and-drop`, { body: params, options });
  }
}

export class SessionKeyboard extends Resource {
  /** Types text at the focused element. `delay` is milliseconds between keys. */
  type(sessionId: string, params: { text: string; delay?: number }, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/keyboard/type`, { body: params, options });
  }
  /** Presses keys together, for example `['Control', 'a']`. */
  shortcut(
    sessionId: string,
    params: { keys: string[]; holdTime?: number },
    options?: RequestOptions,
  ): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/keyboard/shortcut`, { body: params, options });
  }
}

export class SessionClipboard extends Resource {
  /** Text currently in the session clipboard. */
  async get(sessionId: string, options?: RequestOptions): Promise<string> {
    const data = unwrap<{ text?: string }>(await this.http.get(path`/v1/sessions/${sessionId}/clipboard`, { options }));
    return data?.text ?? '';
  }
  set(sessionId: string, text: string, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/clipboard`, { body: { text }, options });
  }
  /** Copies the current selection into the session clipboard and returns it. */
  async copy(sessionId: string, options?: RequestOptions): Promise<string> {
    const body = await this.http.post<{ text?: string }>(path`/v1/sessions/${sessionId}/copy`, { options });
    return body?.text ?? '';
  }
  /** Inserts text at the cursor. */
  paste(sessionId: string, text: string, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/paste`, { body: { text }, options });
  }
}

export class SessionAgentFiles extends Resource {
  /** Uploads a file the agent of this session can use. */
  async upload(
    sessionId: string,
    file: FileInput,
    params: { extract?: boolean } = {},
    options?: RequestOptions,
  ): Promise<UploadResult> {
    return unwrap(
      await this.http.post(path`/v1/sessions/${sessionId}/agent/files`, {
        form: { file },
        query: { extract: params.extract },
        options,
      }),
    );
  }

  async list(sessionId: string, options?: RequestOptions): Promise<Json[]> {
    const data = unwrap<{ files?: Json[] }>(await this.http.get(path`/v1/sessions/${sessionId}/agent/files`, { options }));
    return data?.files ?? [];
  }
}

export class SessionAgent extends Resource {
  readonly files: SessionAgentFiles;

  constructor(http: HttpClient) {
    super(http);
    this.files = new SessionAgentFiles(http);
  }

  /** Pauses the agent working in the session. */
  async pause(sessionId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.post(path`/v1/sessions/${sessionId}/agent/pause`, { options }));
  }

  async resume(sessionId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.post(path`/v1/sessions/${sessionId}/agent/resume`, { options }));
  }

  /** Sessions whose agent is waiting for a person, across the whole platform. */
  async pendingInterventions(options?: RequestOptions): Promise<Counted<Json>> {
    return unwrap(await this.http.get('/v1/sessions/pending-interventions', { options }));
  }

  /** What the agent of this session is asking a person for, if anything. */
  async requestedHumanIntervention(
    sessionId: string,
    options?: RequestOptions,
  ): Promise<{ status: string; message?: string; requests: Json[] }> {
    return unwrap(await this.http.get(path`/v1/sessions/${sessionId}/agent/requested-human-intervention`, { options }));
  }

  /** Answers a pending request so the agent can continue. */
  async respondToHumanIntervention(
    sessionId: string,
    params: HumanInterventionResponse,
    options?: RequestOptions,
  ): Promise<{ status: string; message?: string }> {
    return unwrap(
      await this.http.post(path`/v1/sessions/${sessionId}/agent/respond-to-human-intervention`, { body: params, options }),
    );
  }
}

export interface WaitUntilReadyOptions extends RequestOptions {
  /** Milliseconds between status checks. Defaults to 500. */
  pollInterval?: number;
  /** Milliseconds before giving up. Defaults to 120000. */
  waitTimeout?: number;
}

export class Sessions extends Resource {
  readonly tags: SessionTags;
  readonly tokens: SessionTokens;
  readonly uploads: SessionUploads;
  readonly downloads: SessionDownloads;
  readonly recordings: SessionRecordings;
  readonly mouse: SessionMouse;
  readonly keyboard: SessionKeyboard;
  readonly clipboard: SessionClipboard;
  readonly agent: SessionAgent;

  constructor(http: HttpClient) {
    super(http);
    this.tags = new SessionTags(http);
    this.tokens = new SessionTokens(http);
    this.uploads = new SessionUploads(http);
    this.downloads = new SessionDownloads(http);
    this.recordings = new SessionRecordings(http);
    this.mouse = new SessionMouse(http);
    this.keyboard = new SessionKeyboard(http);
    this.clipboard = new SessionClipboard(http);
    this.agent = new SessionAgent(http);
  }

  /** Starts a browser session and waits until it accepts connections. */
  async create(config: SessionConfig = {}, options?: RequestOptions): Promise<SessionCreated> {
    return unwrap(await this.http.post('/v1/sessions', { body: config, options }));
  }

  /** Starts a session without waiting for it; poll with `asyncStatus` or `waitUntilReady`. */
  async createAsync(config: SessionConfig = {}, options?: RequestOptions): Promise<AsyncSessionCreated> {
    return unwrap(await this.http.post('/v1/sessions/async', { body: config, options }));
  }

  async asyncStatus(requestId: string, options?: RequestOptions): Promise<AsyncSessionStatus> {
    return unwrap(await this.http.get(path`/v1/sessions/async/${requestId}/status`, { options }));
  }

  /** Polls an async creation until the session is ready. Rejects when it failed or was cancelled. */
  async waitUntilReady(requestId: string, options: WaitUntilReadyOptions = {}): Promise<AsyncSessionStatus> {
    const { pollInterval = 500, waitTimeout = 120_000, ...request } = options;
    const deadline = Date.now() + waitTimeout;
    for (;;) {
      const status = await this.asyncStatus(requestId, request);
      if (status.status === 'ready' || status.status === 'completed') return status;
      if (status.status === 'failed' || status.status === 'cancelled') {
        throw new BonnieError(
          `Session creation ${status.status}${status.session?.error ? `: ${status.session.error}` : '.'}`,
          { body: status },
        );
      }
      if (Date.now() >= deadline) throw new BonnieError('Timed out waiting for the session to become ready.', { body: status });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, pollInterval);
        request.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new BonnieError('The wait was aborted.'));
          },
          { once: true },
        );
      });
    }
  }

  /** Paginated list of sessions, running and ended. */
  async list(params: SessionListParams = {}, options?: RequestOptions): Promise<SessionPage> {
    return unwrap(await this.http.get('/v1/sessions', { query: { ...params }, options }));
  }

  /** Sessions that are running now. */
  async listActive(params: SessionFilter = {}, options?: RequestOptions): Promise<Counted<SessionStatusItem>> {
    return unwrap(await this.http.get('/v1/sessions/all/status', { query: { ...params }, options }));
  }

  async retrieve(sessionId: string, options?: RequestOptions): Promise<SessionDetail> {
    return unwrap(await this.http.get(path`/v1/sessions/${sessionId}`, { options }));
  }

  /** Ends a session. */
  async delete(sessionId: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.delete(path`/v1/sessions/${sessionId}`, { options }));
  }

  /** Ends every running session. */
  async deleteAll(options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.delete('/v1/sessions/all', { options }));
  }

  /** Usage over time, grouped by `granularity`. */
  history(params: SessionHistoryParams = {}, options?: RequestOptions): Promise<SessionHistory> {
    return this.http.get('/v1/sessions/history', { query: { ...params }, options });
  }

  /** Open pages (tabs) of a running session. */
  async pages(sessionId: string, options?: RequestOptions): Promise<Counted<SessionPageInfo>> {
    return unwrap(await this.http.get(path`/v1/sessions/${sessionId}/pages`, { options }));
  }

  /** PNG screenshot of the active page. */
  screenshot(sessionId: string, options?: RequestOptions): Promise<BinaryResponse> {
    return this.http.get(path`/v1/sessions/${sessionId}/screenshot`, { as: 'binary', options });
  }

  /** Navigates the active page. */
  goto(sessionId: string, url: string, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/goto`, { body: { url }, options });
  }

  scroll(sessionId: string, params: ScrollParams, options?: RequestOptions): Promise<StatusResult> {
    return this.http.post(path`/v1/sessions/${sessionId}/scroll`, { body: params, options });
  }
}
