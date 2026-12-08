/**
 * Error carrying an HTTP status. The API layer renders it as
 * `{ "error": { "code": <status>, "message": "..." } }`.
 */
export class ApiError extends Error {
  readonly status: number;
  /** Seconds. Only set for rate limiting; concurrency limits never carry it. */
  readonly retryAfter?: number;
  readonly headers?: Record<string, string>;

  constructor(status: number, message: string, options: { retryAfter?: number; headers?: Record<string, string> } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfter = options.retryAfter;
    this.headers = options.headers;
  }

  static badRequest(message: string): ApiError {
    return new ApiError(400, message);
  }
  static unauthorized(message = 'Invalid API key.'): ApiError {
    return new ApiError(401, message);
  }
  static forbidden(message = 'Forbidden.'): ApiError {
    return new ApiError(403, message);
  }
  static notFound(message = 'Not found.'): ApiError {
    return new ApiError(404, message);
  }
  static conflict(message: string): ApiError {
    return new ApiError(409, message);
  }
  /** Too many requests in the current window: the client should retry later. */
  static rateLimited(message: string, retryAfterSeconds: number, headers: Record<string, string> = {}): ApiError {
    return new ApiError(429, message, { retryAfter: Math.max(1, Math.ceil(retryAfterSeconds)), headers });
  }
  /** Too many things running at once: retrying later does not help until something ends. */
  static concurrencyLimited(message: string): ApiError {
    return new ApiError(429, message);
  }
}

export function errorBody(status: number, message: string): { error: { code: number; message: string } } {
  return { error: { code: status, message } };
}
