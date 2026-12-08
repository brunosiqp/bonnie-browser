import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import type { Vault } from '@bonnie/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../automation/db.js';
import { parseAgentAction } from './agent.js';
import { LlmRegistry } from './llm-registry.js';
import { ChatCompletionsProvider, extractJsonObject, LlmError, MessagesProvider, MockProvider } from './llm.js';

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

describe('language model providers', () => {
  let server: http.Server;
  let baseUrl: string;
  const seen: Seen[] = [];
  let status = 200;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        seen.push({ url: request.url ?? '', headers: request.headers, body });
        response.setHeader('content-type', 'application/json');
        response.statusCode = status;
        if (status !== 200) return response.end(JSON.stringify({ error: 'synthetic failure' }));
        if (request.url === '/v1/chat/completions') {
          return response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"done"}' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
        }
        return response.end(JSON.stringify({ content: [{ type: 'text', text: '{"action":' }, { type: 'text', text: '"done"}' }], usage: { input_tokens: 5, output_tokens: 2 } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('chat-completions sends the user supplied model and key', async () => {
    seen.length = 0;
    const provider = new ChatCompletionsProvider({ baseUrl: `${baseUrl}/`, apiKey: 'synthetic-key', model: 'model-a', allowPrivateNetwork: true });
    expect(provider.kind).toBe('chat-completions');
    const reply = await provider.complete({
      json: true,
      temperature: 0,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi', images: [{ mediaType: 'image/png', data: 'AAAA' }] },
      ],
    });
    expect(reply).toEqual({ text: '{"action":"done"}', usage: { inputTokens: 7, outputTokens: 3 } });
    expect(seen[0]?.url).toBe('/v1/chat/completions');
    expect(seen[0]?.headers.authorization).toBe('Bearer synthetic-key');
    expect(seen[0]?.body).toMatchObject({ model: 'model-a', temperature: 0, response_format: { type: 'json_object' } });
    const messages = seen[0]?.body['messages'] as Array<{ role: string; content: unknown }>;
    expect(messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect(messages[1]?.content).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
  });

  it('messages moves the system prompt out and uses the key header', async () => {
    seen.length = 0;
    const provider = new MessagesProvider({ baseUrl, apiKey: 'synthetic-key', model: 'model-b', headers: { 'x-extra': '1' }, allowPrivateNetwork: true });
    expect(provider.kind).toBe('messages');
    const reply = await provider.complete({ model: 'model-c', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] });
    expect(reply.text).toBe('{"action":"done"}');
    expect(seen[0]?.url).toBe('/v1/messages');
    expect(seen[0]?.headers['x-api-key']).toBe('synthetic-key');
    expect(seen[0]?.headers['x-extra']).toBe('1');
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.body).toMatchObject({ model: 'model-c', system: 'sys', max_tokens: 4096 });
    expect(seen[0]?.body['messages']).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it('turns service errors into LlmError without echoing the key or the answer', async () => {
    status = 500;
    try {
      const provider = new ChatCompletionsProvider({ baseUrl, apiKey: 'synthetic-key', model: 'model-a', allowPrivateNetwork: true });
      const error = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(LlmError);
      expect((error as LlmError).status).toBe(500);
      expect((error as LlmError).message).toBe('The model service answered with an error (HTTP 500).');
      expect((error as LlmError).message).not.toContain('synthetic-key');
      expect((error as LlmError).message).not.toContain('synthetic failure');
    } finally {
      status = 200;
    }
  });

  const ask = (provider: ChatCompletionsProvider | MessagesProvider): Promise<unknown> =>
    provider.complete({ messages: [{ role: 'user', content: 'hi' }] }).catch((failure: unknown) => failure);

  it('refuses a loopback or private base URL unless the provider opted in', async () => {
    seen.length = 0;
    for (const url of [baseUrl, 'http://192.168.0.20:11434/v1', 'https://10.0.0.5/v1', 'http://localhost:11434/v1']) {
      const error = await ask(new ChatCompletionsProvider({ baseUrl: url, apiKey: 'synthetic-key', model: 'model-a' }));
      expect(error, url).toBeInstanceOf(LlmError);
      expect((error as LlmError).message, url).toMatch(/address was refused/);
    }
    expect(seen).toHaveLength(0);
  });

  it('refuses metadata and link-local addresses even with the opt-in', async () => {
    for (const url of ['http://169.254.169.254/v1', 'http://[fd00:ec2::254]/v1', 'http://metadata.google.internal/v1', 'http://169.254.10.10/v1']) {
      const error = await ask(new MessagesProvider({ baseUrl: url, apiKey: 'synthetic-key', model: 'model-a', allowPrivateNetwork: true }));
      expect(error, url).toBeInstanceOf(LlmError);
      expect((error as LlmError).message, url).toMatch(/address was refused/);
    }
  });

  it('checks the address a public looking name resolves to', async () => {
    let fetched = 0;
    const provider = new ChatCompletionsProvider({
      baseUrl: 'https://models.example.test/v1',
      apiKey: 'synthetic-key',
      model: 'model-a',
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      fetch: (async () => {
        fetched += 1;
        return new Response('{}');
      }) as typeof fetch,
    });
    const error = await ask(provider);
    expect((error as LlmError).message).toMatch(/resolves to a loopback address/);
    expect(fetched).toBe(0);
  });

  it('does not follow a redirect with the key', async () => {
    const redirector = http.createServer((_request, response) => {
      response.writeHead(307, { Location: `${baseUrl}/chat/completions` });
      response.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', () => resolve()));
    try {
      seen.length = 0;
      const from = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/v1`;
      const error = await ask(new ChatCompletionsProvider({ baseUrl: from, apiKey: 'synthetic-key', model: 'model-a', allowPrivateNetwork: true }));
      expect(error).toBeInstanceOf(LlmError);
      expect(seen).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
    }
  });

  it('adds the private network opt-in to a provider table created before it existed, switched off', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`
      CREATE TABLE llm_providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
        api_key_header TEXT, header_names TEXT NOT NULL DEFAULT '[]', has_key INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO llm_providers (id, name, kind, base_url, model, created_at, updated_at)
      VALUES ('p1', 'legacy', 'chat-completions', 'http://127.0.0.1:11434/v1', 'm', '2026-01-01', '2026-01-01');
    `);
    const registry = new LlmRegistry(new Db(database), {} as Vault);
    expect(registry.get('legacy')).toMatchObject({ baseUrl: 'http://127.0.0.1:11434/v1', allowPrivateNetwork: false });
    // Opening the same database again finds the column in place.
    expect(new LlmRegistry(new Db(database), {} as Vault).list()).toHaveLength(1);
    database.close();
  });

  it('the mock provider replays its script and records the requests', async () => {
    const provider = new MockProvider([{ action: 'wait' }, (request, call) => `call ${call} saw ${request.messages.length}`]);
    expect(provider.kind).toBe('mock');
    expect((await provider.complete({ messages: [{ role: 'user', content: 'a' }] })).text).toBe('{"action":"wait"}');
    expect((await provider.complete({ messages: [{ role: 'user', content: 'b' }] })).text).toBe('call 1 saw 1');
    expect(provider.requests).toHaveLength(2);
    expect(provider.remaining).toBe(0);
    await expect(provider.complete({ messages: [] })).rejects.toBeInstanceOf(LlmError);
  });

  it('parses agent replies and rejects malformed ones', () => {
    expect(extractJsonObject('Sure:\n```json\n{"a":{"b":"}"}}\n```')).toEqual({ a: { b: '}' } });
    expect(parseAgentAction('{"action":"click","ref":4}')).toMatchObject({ action: 'click', ref: 4 });
    expect(() => parseAgentAction('{"action":"click"}')).toThrow(/ref/);
    expect(() => parseAgentAction('{"action":"format_disk"}')).toThrow(/Unknown action/);
    expect(() => parseAgentAction('no json here')).toThrow();
  });
});
