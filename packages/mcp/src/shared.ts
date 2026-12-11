import {
  Bonnie,
  BonnieError,
  ConcurrencyLimitError,
  ConnectionError,
  RateLimitError,
  type SessionConfig,
} from '@bonnie/sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export const MCP_VERSION = '1.0.1';

export type ServerKind = 'browser' | 'platform' | 'docs' | 'site-actions';
export const SERVER_KINDS: readonly ServerKind[] = ['browser', 'platform', 'docs', 'site-actions'];

export interface ServerOptions {
  /** Client to use. Built from `apiKey` and `baseURL` (or the environment) when omitted. */
  client?: Bonnie;
  /** API key. Defaults to `BONNIE_API_KEY`. */
  apiKey?: string;
  /** Base URL of the platform. Defaults to `BONNIE_API_URL`, then `http://127.0.0.1:4780`. */
  baseURL?: string;
  /** Files or directories searched by the docs server. */
  docsPaths?: string[];
  /** OpenAPI document (JSON file) read by the docs server instead of asking the platform. */
  openapiPath?: string;
  /** Existing session the browser server attaches to instead of creating one. */
  sessionId?: string;
  /** Configuration of the session the browser server creates on demand. */
  sessionConfig?: SessionConfig;
  /** Start the on-demand session without a window. Defaults to `false`. */
  headless?: boolean;
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

export function resolveClient(options: ServerOptions): Bonnie {
  if (options.client) return options.client;
  return new Bonnie({
    apiKey: options.apiKey ?? env('BONNIE_API_KEY'),
    baseURL: options.baseURL ?? env('BONNIE_API_URL') ?? env('BONNIE_BASE_URL'),
  });
}

export function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] };
}

export function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value ?? null, null, 2));
}

export function image(data: Uint8Array, mimeType: string, caption?: string): CallToolResult {
  return {
    content: [
      ...(caption ? [{ type: 'text' as const, text: caption }] : []),
      { type: 'image' as const, data: Buffer.from(data).toString('base64'), mimeType },
    ],
  };
}

export function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** True when a 404 answers for the route itself rather than for a resource behind it. */
function isMissingRoute(error: BonnieError): boolean {
  return error.status === 404 && /^Route [A-Z]+ \S+ not found\.?$/.test(error.message);
}

/** A message the caller can act on, for any failure of a tool. */
export function describeError(error: unknown): string {
  if (error instanceof RateLimitError) {
    return `The platform is rate limiting requests. Wait ${error.retryAfter} seconds and try again.`;
  }
  if (error instanceof ConcurrencyLimitError) {
    return `${error.message} End a running session before starting another.`;
  }
  if (error instanceof ConnectionError) {
    return `${error.message} Check that the Bonnie platform is running and that BONNIE_API_URL is correct.`;
  }
  if (error instanceof BonnieError) {
    if (error.status === 401) return `${error.message} Check BONNIE_API_KEY.`;
    if (error.status === 501 || isMissingRoute(error)) {
      return `This platform does not provide this feature yet (HTTP ${error.status}: ${error.message})`;
    }
    return error.status ? `${error.message} (HTTP ${error.status})` : error.message;
  }
  if (error instanceof Error) return error.message.split('\n')[0] ?? error.message;
  return String(error);
}

/** Wraps a tool handler so that failures come back as tool errors instead of protocol errors. */
export function guarded<Args>(
  handler: (args: Args) => Promise<CallToolResult>,
  onError: (error: unknown) => string = describeError,
): (args: Args) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      return failure(onError(error));
    }
  };
}

/** Removes `undefined` values so they are not sent as JSON nulls or empty keys. */
export function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
