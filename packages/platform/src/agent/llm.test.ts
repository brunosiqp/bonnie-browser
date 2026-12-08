import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAgentAction } from './agent.js';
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
    const provider = new ChatCompletionsProvider({ baseUrl: `${baseUrl}/`, apiKey: 'synthetic-key', model: 'model-a' });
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
    const provider = new MessagesProvider({ baseUrl, apiKey: 'synthetic-key', model: 'model-b', headers: { 'x-extra': '1' } });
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

  it('turns service errors into LlmError without echoing the key', async () => {
    status = 500;
    try {
      const provider = new ChatCompletionsProvider({ baseUrl, apiKey: 'synthetic-key', model: 'model-a' });
      const error = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] }).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(LlmError);
      expect((error as LlmError).status).toBe(500);
      expect((error as LlmError).message).not.toContain('synthetic-key');
    } finally {
      status = 200;
    }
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
