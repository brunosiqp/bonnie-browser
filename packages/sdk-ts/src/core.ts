import { AbortError, BonnieError, ConnectionError, RateLimitError, ServerError, TimeoutError, errorFromResponse } from './errors.js';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:4780';
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 2;
export const SDK_VERSION = '1.0.0';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** API key. Defaults to the `BONNIE_API_KEY` environment variable. */
  apiKey?: string;
  /** Base URL of the platform. Defaults to `BONNIE_BASE_URL`, then `http://127.0.0.1:4780`. */
  baseURL?: string;
  /** Milliseconds before a single attempt is abandoned. Defaults to 60000. `0` disables. */
  timeout?: number;
  /** Extra attempts after a retryable failure. Defaults to 2. */
  maxRetries?: number;
  /** Headers sent with every request. */
  defaultHeaders?: Record<string, string>;
  /** `fetch` implementation. Defaults to the global one. */
  fetch?: FetchLike;
}

/** Per-call options accepted as the last argument of every method. */
export interface RequestOptions {
  /** Cancels the call, including the waits between retries. */
  signal?: AbortSignal;
  /** Overrides the client timeout for this call, in milliseconds. */
  timeout?: number;
  /** Overrides the client retry count for this call. */
  maxRetries?: number;
  /** Extra headers for this call. */
  headers?: Record<string, string>;
}

export type QueryValue = string | number | boolean | null | undefined | ReadonlyArray<string | number>;
export type Query = Record<string, QueryValue>;

/** A file for multipart uploads. */
export type FileInput =
  | Blob
  | Uint8Array
  | ArrayBuffer
  | { data: Blob | Uint8Array | ArrayBuffer | string; filename?: string; contentType?: string };

export interface BinaryResponse {
  data: Uint8Array;
  contentType: string;
  /** File name from `Content-Disposition`, when the server sent one. */
  filename?: string;
}

type ResponseKind = 'json' | 'text' | 'binary';

interface CallSpec {
  query?: Query;
  body?: unknown;
  /** Multipart fields. Values that are files are sent as file parts. */
  form?: Record<string, FileInput | string | number | boolean | undefined>;
  as?: ResponseKind;
  /** Retry on 5xx and connection failures even though the method is not idempotent. */
  idempotent?: boolean;
  options?: RequestOptions;
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const MAX_BACKOFF_MS = 8_000;
const MAX_RETRY_AFTER_MS = 60_000;

function readEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const value = env?.[name];
  return value === undefined || value === '' ? undefined : value;
}

/** Path segment encoder for template literals: `path\`/v1/sessions/${id}\``. */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let out = strings[0] ?? '';
  values.forEach((value, index) => {
    const text = String(value);
    if (text === '') throw new BonnieError('A path parameter is empty.');
    out += encodeURIComponent(text) + (strings[index + 1] ?? '');
  });
  return out;
}

function toBlob(data: Blob | Uint8Array | ArrayBuffer | string, contentType?: string): Blob {
  if (data instanceof Blob) return contentType && !data.type ? new Blob([data], { type: contentType }) : data;
  const part = typeof data === 'string' ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
  return new Blob([part], { type: contentType ?? 'application/octet-stream' });
}

function isFileInput(value: unknown): value is FileInput {
  return (
    value instanceof Blob ||
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    (typeof value === 'object' && value !== null && 'data' in value)
  );
}

function buildForm(fields: NonNullable<CallSpec['form']>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (!isFileInput(value)) {
      form.append(name, String(value));
      continue;
    }
    if (value instanceof Blob || value instanceof Uint8Array || value instanceof ArrayBuffer) {
      const blob = toBlob(value);
      const named = (value as { name?: unknown }).name;
      form.append(name, blob, typeof named === 'string' && named ? named : 'file');
    } else {
      form.append(name, toBlob(value.data, value.contentType), value.filename ?? 'file');
    }
  }
  return form;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function filenameOf(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain?.[1]?.trim();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError('The request was aborted.', { cause: signal.reason }));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortError('The request was aborted.', { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** HTTP layer shared by every resource: auth, encoding, errors, retries and timeouts. */
export class HttpClient {
  readonly apiKey: string | undefined;
  readonly baseURL: string;
  readonly timeout: number;
  readonly maxRetries: number;
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: FetchLike;

  constructor(options: ClientOptions = {}) {
    this.apiKey = options.apiKey ?? readEnv('BONNIE_API_KEY');
    this.baseURL = (options.baseURL ?? readEnv('BONNIE_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.defaultHeaders = options.defaultHeaders ?? {};
    const fetchImpl = options.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (!fetchImpl) throw new BonnieError('No fetch implementation is available; pass one in the `fetch` option.');
    this.fetchImpl = options.fetch ?? ((input, init) => fetchImpl(input, init));
  }

  /** Absolute URL of an API path with its query string. */
  url(pathname: string, query?: Query): string {
    const url = new URL(this.baseURL + (pathname.startsWith('/') ? pathname : `/${pathname}`));
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    return url.toString();
  }

  get<T>(pathname: string, spec: CallSpec = {}): Promise<T> {
    return this.request<T>('GET', pathname, spec);
  }
  post<T>(pathname: string, spec: CallSpec = {}): Promise<T> {
    return this.request<T>('POST', pathname, spec);
  }
  put<T>(pathname: string, spec: CallSpec = {}): Promise<T> {
    return this.request<T>('PUT', pathname, spec);
  }
  patch<T>(pathname: string, spec: CallSpec = {}): Promise<T> {
    return this.request<T>('PATCH', pathname, spec);
  }
  delete<T>(pathname: string, spec: CallSpec = {}): Promise<T> {
    return this.request<T>('DELETE', pathname, spec);
  }

  async request<T>(method: string, pathname: string, spec: CallSpec = {}): Promise<T> {
    const options = spec.options ?? {};
    const maxRetries = Math.max(0, options.maxRetries ?? this.maxRetries);
    const idempotent = spec.idempotent ?? IDEMPOTENT_METHODS.has(method);
    const url = this.url(pathname, spec.query);

    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.attempt<T>(method, url, spec, options);
      } catch (error) {
        if (attempt >= maxRetries) throw error;
        const delay = this.retryDelay(error, attempt, idempotent);
        if (delay === null) throw error;
        await sleep(delay, options.signal);
      }
    }
  }

  /** Milliseconds to wait before the next attempt, or `null` when the failure must not be retried. */
  private retryDelay(error: unknown, attempt: number, idempotent: boolean): number | null {
    // A rate-limited request was not processed, so repeating it is safe for any method.
    if (error instanceof RateLimitError) {
      const wait = error.retryAfter * 1000;
      return wait <= MAX_RETRY_AFTER_MS ? wait : null;
    }
    const transient = error instanceof ServerError || (error instanceof ConnectionError && !(error instanceof TimeoutError));
    if (!transient || !idempotent) return null;
    const base = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt);
    return Math.round(base * (0.75 + Math.random() * 0.5));
  }

  private async attempt<T>(method: string, url: string, spec: CallSpec, options: RequestOptions): Promise<T> {
    const headers: Record<string, string> = {
      accept: spec.as === 'json' || spec.as === undefined ? 'application/json' : '*/*',
      'user-agent': `bonnie-sdk-ts/${SDK_VERSION}`,
      ...this.defaultHeaders,
      ...(this.apiKey ? { 'bonnie-api-key': this.apiKey } : {}),
      ...options.headers,
    };
    let body: FormData | string | undefined;
    if (spec.form) {
      body = buildForm(spec.form);
    } else if (spec.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(spec.body);
    }

    const timeout = options.timeout ?? this.timeout;
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeout)
        : undefined;
    const onAbort = (): void => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { method, headers, body, signal: controller.signal, redirect: 'follow' });
      } catch (error) {
        throw this.transportError(error, timedOut, options.signal, timeout);
      }
      const responseHeaders = headersToRecord(response.headers);
      if (!response.ok) {
        let parsed: unknown;
        try {
          const text = await response.text();
          try {
            parsed = text ? JSON.parse(text) : undefined;
          } catch {
            parsed = text;
          }
        } catch {
          parsed = undefined;
        }
        throw errorFromResponse(response.status, parsed, responseHeaders);
      }
      try {
        return (await this.decode(response, spec.as ?? 'json')) as T;
      } catch (error) {
        if (error instanceof BonnieError) throw error;
        throw this.transportError(error, timedOut, options.signal, timeout);
      }
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  private transportError(error: unknown, timedOut: boolean, signal: AbortSignal | undefined, timeout: number): BonnieError {
    if (signal?.aborted) return new AbortError('The request was aborted.', { cause: signal.reason ?? error });
    if (timedOut) return new TimeoutError(`The request timed out after ${timeout} ms.`, { cause: error });
    const reason = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
    return new ConnectionError(`Could not reach ${this.baseURL} (${reason}${cause}).`, { cause: error });
  }

  private async decode(response: Response, kind: ResponseKind): Promise<unknown> {
    if (kind === 'binary') {
      const result: BinaryResponse = {
        data: new Uint8Array(await response.arrayBuffer()),
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      };
      const filename = filenameOf(response.headers.get('content-disposition'));
      if (filename) result.filename = filename;
      return result;
    }
    const text = await response.text();
    if (kind === 'text') return text;
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new BonnieError('The response is not valid JSON.', {
        status: response.status,
        body: text.slice(0, 2000),
        headers: headersToRecord(response.headers),
        cause: error,
      });
    }
  }
}

/** Base class of the resource groups. */
export abstract class Resource {
  constructor(protected readonly http: HttpClient) {}
}

/** Returns `body.data` when the response uses the `{ data: ... }` envelope, otherwise the body itself. */
export function unwrap<T>(body: unknown): T {
  if (body && typeof body === 'object' && !Array.isArray(body) && 'data' in body) {
    return (body as { data: T }).data;
  }
  return body as T;
}
