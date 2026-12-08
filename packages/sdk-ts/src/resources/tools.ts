import { Resource, path, unwrap, type BinaryResponse, type RequestOptions } from '../core.js';
import type {
  Counted,
  ExecuteCodeResult,
  FetchWebpageParams,
  PagePdfParams,
  PerformWebTaskParams,
  PerformWebTaskResult,
  Profile,
  ProfileCreateParams,
  ScreenshotParams,
  StatusResult,
  WebTaskStatus,
} from '../types.js';

function split<T extends { sessionId?: string }>(params: T): { query: { sessionId?: string }; body: Omit<T, 'sessionId'> } {
  const { sessionId, ...body } = params;
  return { query: { sessionId }, body };
}

export class Tools extends Resource {
  /** Rendered content of a page as HTML (default) or Markdown. */
  fetchWebpage(params: FetchWebpageParams, options?: RequestOptions): Promise<string> {
    return this.http.post('/v1/tools/fetch/webpage', { ...split(params), as: 'text', options });
  }

  /** Screenshot of a URL, or of the active page of `sessionId`. */
  screenshot(params: ScreenshotParams = {}, options?: RequestOptions): Promise<BinaryResponse> {
    return this.http.post('/v1/tools/screenshot', { ...split(params), as: 'binary', options });
  }

  /** PDF of a URL, or of the active page of `sessionId`. */
  pagePdf(params: PagePdfParams = {}, options?: RequestOptions): Promise<BinaryResponse> {
    return this.http.post('/v1/tools/page-pdf', { ...split(params), as: 'binary', options });
  }

  /**
   * Asks the platform agent to carry out a task described in natural language.
   * With `async: true` the answer carries a `workflow_id` for `webTaskStatus`.
   */
  async performWebTask(params: PerformWebTaskParams, options?: RequestOptions): Promise<PerformWebTaskResult> {
    return unwrap(await this.http.post('/v1/tools/perform-web-task', { ...split(params), options }));
  }

  async webTaskStatus(workflowId: string, options?: RequestOptions): Promise<WebTaskStatus> {
    return unwrap(await this.http.get(path`/v1/tools/perform-web-task/${workflowId}/status`, { options }));
  }

  /** Runs automation code inside a session (a short-lived one when `sessionId` is omitted). */
  executeCode(params: { code: string; sessionId?: string }, options?: RequestOptions): Promise<ExecuteCodeResult> {
    return this.http.post('/v1/tools/execute-code', { ...split(params), options });
  }
}

export class Profiles extends Resource {
  /** Saves the browser state of a running session as a named profile once the session ends. */
  async create(params: ProfileCreateParams, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.post('/v1/profiles', { body: params, options }));
  }

  async list(options?: RequestOptions): Promise<Counted<Profile>> {
    return unwrap(await this.http.get('/v1/profiles', { options }));
  }

  async retrieve(name: string, options?: RequestOptions): Promise<Profile> {
    return unwrap(await this.http.get(path`/v1/profiles/${name}`, { options }));
  }

  async delete(name: string, options?: RequestOptions): Promise<StatusResult> {
    return unwrap(await this.http.delete(path`/v1/profiles/${name}`, { options }));
  }
}
