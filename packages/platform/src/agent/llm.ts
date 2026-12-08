/**
 * Language model providers. The platform never ships credentials: every
 * provider is configured by the owner with a base URL, a model name and their
 * own key. Two wire formats are supported out of the box, plus a `mock`
 * provider that replays scripted replies for deterministic tests.
 */

import { SsrfError, checkTargetUrl, resolveTarget, safeRequest, type LookupFn, type TargetPolicy } from '../resources/ssrf.js';

export interface LlmImage {
  mediaType: string;
  /** Base64 encoded bytes. */
  data: string;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  images?: LlmImage[];
}

export interface LlmRequest {
  messages: LlmMessage[];
  /** Overrides the model configured on the provider. */
  model?: string;
  maxTokens?: number;
  temperature?: number;
  /** Ask for a JSON object when the wire format has a switch for it. */
  json?: boolean;
  timeoutMs?: number;
}

export interface LlmResponse {
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface LlmProvider {
  /** Wire format or implementation name, e.g. `chat-completions`. */
  readonly kind: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export interface HttpProviderOptions {
  /** Base URL including the version prefix, e.g. `http://127.0.0.1:8080/v1`. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Extra headers required by the service, such as an API version header. */
  headers?: Record<string, string>;
  /** Header that carries the key. The default depends on the wire format. */
  apiKeyHeader?: string;
  fetch?: typeof fetch;
  defaultMaxTokens?: number;
  /**
   * Accept a base URL on loopback or a private network (and plain `http`), as
   * local model servers need. Off by default; metadata and link-local
   * addresses are refused either way.
   */
  allowPrivateNetwork?: boolean;
  /** Name resolution used for the address check. Defaults to the system resolver. */
  lookup?: LookupFn;
}

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** The outbound policy of a provider, shared by configuration time and request time checks. */
export function providerTargetPolicy(allowPrivateNetwork: boolean): TargetPolicy {
  return { allowPrivateTargets: allowPrivateNetwork };
}

async function postJson(
  options: HttpProviderOptions,
  path: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const url = `${options.baseUrl.replace(/\/+$/, '')}${path}`;
  const policy = providerTargetPolicy(options.allowPrivateNetwork === true);
  const request = {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers, ...(options.headers ?? {}) },
    body: JSON.stringify(body),
  };
  let status: number;
  let raw: string;
  try {
    if (options.fetch) {
      await resolveTarget(checkTargetUrl(url, policy), policy, options.lookup);
      // A redirect would carry the key to a host that was not checked.
      const response = await options.fetch(url, { ...request, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      status = response.status;
      raw = await response.text();
    } else {
      const response = await safeRequest(url, {
        ...request,
        timeoutMs,
        policy,
        lookup: options.lookup,
        maxRedirects: 0,
        maxBodyBytes: MAX_RESPONSE_BYTES,
      });
      status = response.status;
      raw = response.body ?? '';
    }
  } catch (error) {
    if (error instanceof SsrfError) throw new LlmError(`The model service address was refused: ${error.message}`);
    // The message of a transport error never contains request headers.
    throw new LlmError(`The model request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // The body of a failed answer is not repeated: it is whatever the configured address chose to send.
  if (status < 200 || status > 299) throw new LlmError(`The model service answered with an error (HTTP ${status}).`, status);
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new LlmError('The model service did not answer with JSON.', status);
  }
}

/** Adapter for services that implement the "chat completions" request format. */
export class ChatCompletionsProvider implements LlmProvider {
  readonly kind = 'chat-completions';

  constructor(private readonly options: HttpProviderOptions) {}

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const messages = request.messages.map((message) => ({
      role: message.role,
      content: message.images?.length
        ? [
            { type: 'text', text: message.content },
            ...message.images.map((image) => ({
              type: 'image_url',
              image_url: { url: `data:${image.mediaType};base64,${image.data}` },
            })),
          ]
        : message.content,
    }));
    const body: Record<string, unknown> = { model: request.model ?? this.options.model, messages };
    const maxTokens = request.maxTokens ?? this.options.defaultMaxTokens;
    if (maxTokens !== undefined) body['max_tokens'] = maxTokens;
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    if (request.json) body['response_format'] = { type: 'json_object' };
    const headers: Record<string, string> = {};
    if (this.options.apiKey) {
      if (this.options.apiKeyHeader) headers[this.options.apiKeyHeader] = this.options.apiKey;
      else headers['authorization'] = `Bearer ${this.options.apiKey}`;
    }
    const data = await postJson(this.options, '/chat/completions', headers, body, request.timeoutMs ?? 120_000);
    const choice = (data['choices'] as Array<{ message?: { content?: unknown } }> | undefined)?.[0];
    const content = choice?.message?.content;
    const text = Array.isArray(content)
      ? content.map((part) => (typeof part === 'string' ? part : String((part as { text?: unknown }).text ?? ''))).join('')
      : typeof content === 'string'
        ? content
        : '';
    const usage = data['usage'] as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    return { text, usage: { inputTokens: usage?.prompt_tokens, outputTokens: usage?.completion_tokens } };
  }
}

/** Adapter for services that implement the "messages" request format. */
export class MessagesProvider implements LlmProvider {
  readonly kind = 'messages';

  constructor(private readonly options: HttpProviderOptions) {}

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const system = request.messages
      .filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n\n');
    const messages = request.messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role,
        content: [
          ...(message.images ?? []).map((image) => ({
            type: 'image',
            source: { type: 'base64', media_type: image.mediaType, data: image.data },
          })),
          { type: 'text', text: message.content },
        ],
      }));
    const body: Record<string, unknown> = {
      model: request.model ?? this.options.model,
      max_tokens: request.maxTokens ?? this.options.defaultMaxTokens ?? 4096,
      messages,
    };
    if (system) body['system'] = system;
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    const headers: Record<string, string> = {};
    if (this.options.apiKey) headers[this.options.apiKeyHeader ?? 'x-api-key'] = this.options.apiKey;
    const data = await postJson(this.options, '/messages', headers, body, request.timeoutMs ?? 120_000);
    const content = data['content'];
    const text = Array.isArray(content)
      ? content
          .filter((part): part is { type: string; text: string } => (part as { type?: unknown }).type === 'text')
          .map((part) => part.text)
          .join('')
      : '';
    const usage = data['usage'] as { input_tokens?: number; output_tokens?: number } | undefined;
    return { text, usage: { inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens } };
  }
}

export type ScriptedReply = string | Record<string, unknown> | ((request: LlmRequest, call: number) => string | Record<string, unknown>);

/**
 * Deterministic provider: answers with the scripted replies in order and
 * records every request it received, so tests can inspect the exact prompts.
 */
export class MockProvider implements LlmProvider {
  readonly kind = 'mock';
  readonly requests: LlmRequest[] = [];
  private readonly replies: ScriptedReply[];

  constructor(replies: ScriptedReply[]) {
    this.replies = [...replies];
  }

  /** Appends more replies to the script. */
  push(...replies: ScriptedReply[]): void {
    this.replies.push(...replies);
  }

  get remaining(): number {
    return Math.max(0, this.replies.length - this.requests.length);
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const call = this.requests.length;
    this.requests.push(structuredClone(request));
    const reply = this.replies[call];
    if (reply === undefined) throw new LlmError(`The mock provider has no reply for call ${call + 1}.`);
    const value = typeof reply === 'function' ? reply(request, call) : reply;
    return { text: typeof value === 'string' ? value : JSON.stringify(value) };
  }
}

/** Finds the first JSON object in a model reply, tolerating code fences and surrounding prose. */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('The reply contains no JSON object.');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(text.slice(start, index + 1));
    }
  }
  throw new Error('The JSON object in the reply is not closed.');
}
