/** Base class of every error thrown by the client. */
export class BonnieError extends Error {
  /** HTTP status of the response, or `0` when no response was received. */
  readonly status: number;
  /** Error code reported by the API in `error.code`; falls back to the HTTP status. */
  readonly code: number | string;
  /** Parsed response body, when there was one. */
  readonly body?: unknown;
  /** Response headers, lower-cased. */
  readonly headers: Record<string, string>;

  constructor(
    message: string,
    options: { status?: number; code?: number | string; body?: unknown; headers?: Record<string, string>; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.status = options.status ?? 0;
    this.code = options.code ?? this.status;
    this.body = options.body;
    this.headers = options.headers ?? {};
  }
}

/** 400 or 422: the request was rejected as invalid. */
export class BadRequestError extends BonnieError {}
/** 401: the API key is missing or invalid. */
export class AuthenticationError extends BonnieError {}
/** 403: the API key lacks the scope for this call. */
export class PermissionDeniedError extends BonnieError {}
/** 404: the resource, or the route itself, does not exist. */
export class NotFoundError extends BonnieError {}
/** 409: the resource is in a state that does not allow the call. */
export class ConflictError extends BonnieError {}
/** 5xx: the platform failed to handle the request. */
export class ServerError extends BonnieError {}

/**
 * 429 with a `Retry-After` header: too many requests in the current window.
 * Waiting `retryAfter` seconds and trying again is expected to work.
 */
export class RateLimitError extends BonnieError {
  /** Seconds to wait before retrying. */
  readonly retryAfter: number;

  constructor(message: string, retryAfter: number, options: ConstructorParameters<typeof BonnieError>[1] = {}) {
    super(message, options);
    this.retryAfter = retryAfter;
  }
}

/**
 * 429 without `Retry-After`: too many things are running at once. Retrying
 * does not help until something ends (for example a session).
 */
export class ConcurrencyLimitError extends BonnieError {}

/** The request never produced a response (connection refused, DNS, reset). */
export class ConnectionError extends BonnieError {}

/** The request did not finish within the configured timeout. */
export class TimeoutError extends ConnectionError {}

/** The caller's `AbortSignal` fired. */
export class AbortError extends BonnieError {}

/** Seconds from a `Retry-After` header (delta seconds or HTTP date); `undefined` when absent or malformed. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - now) / 1000));
}

function messageOf(body: unknown, status: number): { message: string; code: number | string } {
  if (body && typeof body === 'object') {
    const error = (body as { error?: unknown }).error;
    if (error && typeof error === 'object') {
      const { message, code } = error as { message?: unknown; code?: unknown };
      return {
        message: typeof message === 'string' && message ? message : `Request failed with status ${status}.`,
        code: typeof code === 'number' || typeof code === 'string' ? code : status,
      };
    }
    if (typeof error === 'string') return { message: error, code: status };
    const message = (body as { message?: unknown }).message;
    if (typeof message === 'string' && message) return { message, code: status };
  }
  if (typeof body === 'string' && body.trim()) return { message: body.trim().slice(0, 500), code: status };
  return { message: `Request failed with status ${status}.`, code: status };
}

/** Maps an error response to the matching error class. */
export function errorFromResponse(status: number, body: unknown, headers: Record<string, string>): BonnieError {
  const { message, code } = messageOf(body, status);
  const options = { status, code, body, headers };
  if (status === 429) {
    const retryAfter = parseRetryAfter(headers['retry-after']);
    return retryAfter !== undefined
      ? new RateLimitError(message, retryAfter, options)
      : new ConcurrencyLimitError(message, options);
  }
  if (status === 400 || status === 422) return new BadRequestError(message, options);
  if (status === 401) return new AuthenticationError(message, options);
  if (status === 403) return new PermissionDeniedError(message, options);
  if (status === 404) return new NotFoundError(message, options);
  if (status === 409) return new ConflictError(message, options);
  if (status >= 500) return new ServerError(message, options);
  return new BonnieError(message, options);
}
