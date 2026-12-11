import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { HumanInterventionRequest } from '../../agent/interventions.js';
import { LLM_PROVIDER_KINDS, type LlmProviderRecord } from '../../agent/llm-registry.js';
import type { AgentRunRecord, WebTaskOutcome } from '../../agent/service.js';
import { ApiError } from '../../errors.js';
import { isMultipartRequest, receiveForm } from '../../resources/multipart.js';
import { requireScope } from '../auth.js';
import { defineRoute, type RouteDefinition } from '../route.js';
import { SESSION_VIEW_CONDITION, hasSessionAccess, requireSessionAccess } from '../session-scopes.js';

const AGENT = 'Agent';
const PROVIDERS = 'Language model providers';
/** Files accepted in one upload request. */
const MAX_AGENT_FILES = 50;

const WebTaskSchema = z.object({
  prompt: z.string().min(1).max(20_000),
  url: z.string().max(2000).optional(),
  agent: z.string().max(100).optional(),
  provider: z.string().max(120).optional(),
  model: z.string().max(200).optional(),
  max_steps: z.number().int().min(1).max(200).optional(),
  llm_timeout: z.number().min(1).max(600).optional(),
  human_intervention: z.boolean().optional(),
  secret_values: z.record(z.string(), z.string().min(1)).optional(),
  secret_domains: z.array(z.string().min(1).max(253)).max(20).optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  screenshots: z.boolean().optional(),
  tags: z.array(z.string().min(1).max(200)).max(100).optional(),
  /** Answer right away with the workflow id; poll the status route for the result. */
  async: z.boolean().optional(),
});

const SessionQuerySchema = z.object({ sessionId: z.string().optional() });

const ProviderSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/).max(120),
  kind: z.enum(LLM_PROVIDER_KINDS),
  base_url: z.string().min(1).max(2000),
  model: z.string().min(1).max(200),
  api_key: z.string().max(4000).optional(),
  api_key_header: z.string().regex(/^[A-Za-z0-9-]+$/).max(100).optional(),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/).max(100), z.string().max(4000)).optional(),
  /** Accept a base URL on loopback or a private network, for local model servers. */
  allow_private_network: z.boolean().optional(),
  is_default: z.boolean().optional(),
});

function outcome(result: WebTaskOutcome): Record<string, unknown> {
  return {
    workflowId: result.workflowId,
    sessionId: result.sessionId,
    status: result.status,
    result: result.result,
    ...(result.error ? { error: result.error } : {}),
    steps: result.steps,
    tags: result.tags,
  };
}

function runStatus(run: AgentRunRecord): Record<string, unknown> {
  return {
    workflowId: run.id,
    sessionId: run.sessionId,
    status: run.status,
    result: run.result,
    ...(run.error ? { error: run.error } : {}),
    steps: run.steps,
    tags: run.tags,
    transcript: run.transcript,
    created_at: run.createdAt,
    ended_at: run.endedAt,
  };
}

function intervention(request: HumanInterventionRequest): Record<string, unknown> {
  return {
    request_id: request.requestId,
    session_id: request.sessionId,
    message: request.message,
    input_type: request.inputType,
    ...(request.fields ? { fields: request.fields } : {}),
    source: request.source,
    created_at: request.createdAt,
  };
}

/** Public view of a provider. The key and header values stay in the vault. */
function provider(record: LlmProviderRecord): Record<string, unknown> {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    base_url: record.baseUrl,
    model: record.model,
    api_key_header: record.apiKeyHeader,
    header_names: record.headerNames,
    has_key: record.hasKey,
    allow_private_network: record.allowPrivateNetwork,
    is_default: record.isDefault,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

export function agentRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/tools/perform-web-task',
      summary: 'Let the agent carry out a task in a browser session',
      tag: AGENT,
      scope: 'agent:use',
      conditionalScopes: [{ scope: 'sessions:interact', when: '`sessionId` lets the agent work in an existing session' }],
      query: SessionQuerySchema,
      body: WebTaskSchema,
      handler: async ({ query, body, key }, context) => {
        if (query.sessionId) requireScope(key, 'sessions:interact');
        const { async: background, ...input } = body;
        const started = await context.agent.start(input, { sessionId: query.sessionId, apiKeyId: key?.id ?? null });
        if (background) {
          started.done.catch(() => undefined);
          return { data: { workflowId: started.workflowId, sessionId: started.sessionId, status: 'RUNNING' } };
        }
        return { data: outcome(await started.done) };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/tools/perform-web-task/:workflowId/status',
      summary: 'Status, result and transcript of an agent run',
      tag: AGENT,
      scope: 'agent:use',
      // The transcript is what happened in the session of the run.
      conditionalScopes: SESSION_VIEW_CONDITION,
      handler: ({ params, key }, context) => {
        const run = context.agent.getRun(params['workflowId'] ?? '');
        if (!run) throw ApiError.notFound('Workflow not found.');
        requireSessionAccess(context, key, run.sessionId, 'sessions:view');
        return { data: runStatus(run) };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:sessionId/agent/files',
      summary: 'Upload files the agent of a session can attach to forms',
      tag: AGENT,
      scope: 'agent:use',
      // The files land inside a running session.
      alsoRequires: ['sessions:interact'],
      query: z.object({ extract: z.enum(['true', 'false']).optional(), filename: z.string().max(255).optional() }),
      handler: async ({ params, query, body, raw }, context) => {
        const session = context.engine.requireReady(params['sessionId'] ?? '');
        const extract = query.extract !== 'false';
        const maxFileBytes = context.resources.files.maxUploadBytes;
        const names: string[] = [];
        if (isMultipartRequest(raw)) {
          // Each file goes to disk first and is handed over one at a time.
          const form = await receiveForm(raw, {
            tmpDir: path.join(session.workDir, 'incoming'),
            maxFileBytes,
            maxFiles: MAX_AGENT_FILES,
          });
          try {
            if (form.files.length === 0) throw ApiError.badRequest('The request carries no file.');
            for (const file of form.files) {
              const upload = { filename: file.filename || 'upload.bin', data: await readFile(file.tmpPath) };
              names.push(...(await context.agent.saveFile(session.id, upload, extract)));
            }
          } finally {
            await form.discard();
          }
        } else if (Buffer.isBuffer(body)) {
          if (body.length === 0) throw ApiError.badRequest('The request carries no file.');
          if (body.length > maxFileBytes) throw new ApiError(413, `The file is larger than the limit of ${maxFileBytes} bytes.`);
          names.push(...(await context.agent.saveFile(session.id, { filename: query.filename ?? 'upload.bin', data: body }, extract)));
        } else {
          throw ApiError.badRequest('Send the files as multipart/form-data, or one file as application/octet-stream.');
        }
        return { data: { status: 'success', files: names } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:sessionId/agent/files',
      summary: 'List the files uploaded for the agent of a session',
      tag: AGENT,
      scope: 'agent:use',
      conditionalScopes: SESSION_VIEW_CONDITION,
      handler: async ({ params, key }, context) => {
        requireSessionAccess(context, key, params['sessionId'], 'sessions:view');
        const files = await context.agent.listFiles(params['sessionId'] ?? '');
        return { data: { count: files.length, files } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:session_id/agent/pause',
      summary: 'Pause the agent of a session between steps',
      tag: AGENT,
      scope: 'agent:use',
      alsoRequires: ['sessions:interact'],
      handler: ({ params }, context) => {
        context.agent.pause(params['session_id'] ?? '');
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:session_id/agent/resume',
      summary: 'Resume a paused agent',
      tag: AGENT,
      scope: 'agent:use',
      alsoRequires: ['sessions:interact'],
      handler: ({ params }, context) => {
        context.agent.resume(params['session_id'] ?? '');
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/sessions/pending-interventions',
      summary: 'Requests for human help open in the sessions the key may see (its own, or all of them with `sessions:view`)',
      tag: AGENT,
      scope: 'agent:use',
      handler: ({ key }, context) => {
        const items = context.agent.interventions
          .list()
          .filter((request) => hasSessionAccess(context, key, request.sessionId, 'sessions:view'))
          .map(intervention);
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/agent/requested-human-intervention',
      summary: 'Requests for human help open in a session',
      tag: AGENT,
      scope: 'agent:use',
      conditionalScopes: SESSION_VIEW_CONDITION,
      handler: ({ params, key }, context) => {
        const sessionId = params['session_id'] ?? '';
        requireSessionAccess(context, key, sessionId, 'sessions:view');
        if (!context.engine.get(sessionId) && !context.store.getSession(sessionId)) throw ApiError.notFound('Session not found.');
        const items = context.agent.interventions.list(sessionId).map(intervention);
        return { data: { paused: context.agent.interventions.isPaused(sessionId), count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:session_id/agent/respond-to-human-intervention',
      summary: 'Answer a request for human help',
      tag: AGENT,
      scope: 'agent:use',
      // The answer is typed into the session by the agent.
      alsoRequires: ['sessions:interact'],
      body: z.object({ request_id: z.string().optional(), response: z.unknown() }),
      handler: ({ params, body }, context) => {
        if (!context.agent.interventions.respond(params['session_id'] ?? '', body.request_id, body.response ?? null)) {
          throw ApiError.notFound('No open request for human intervention.');
        }
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/llm-providers',
      summary: 'Configure a language model provider with your own key',
      tag: PROVIDERS,
      scope: 'llm:write',
      body: ProviderSchema,
      handler: async ({ body }, context) => ({ data: provider(await context.llm.create(body)) }),
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/llm-providers',
      summary: 'List the configured language model providers',
      tag: PROVIDERS,
      scope: 'llm:read',
      handler: (_request, context) => {
        const items = context.llm.list().map(provider);
        return { data: { count: items.length, items, registered: context.llm.runtimeNames() } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/llm-providers/:providerId',
      summary: 'Get a language model provider',
      tag: PROVIDERS,
      scope: 'llm:read',
      handler: ({ params }, context) => {
        const record = context.llm.get(params['providerId'] ?? '');
        if (!record) throw ApiError.notFound('Provider not found.');
        return { data: provider(record) };
      },
    }),
    defineRoute({
      method: 'PATCH',
      path: '/v1/llm-providers/:providerId',
      summary: 'Update a language model provider',
      tag: PROVIDERS,
      scope: 'llm:write',
      body: ProviderSchema.partial(),
      handler: async ({ params, body }, context) => ({ data: provider(await context.llm.update(params['providerId'] ?? '', body)) }),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/llm-providers/:providerId',
      summary: 'Delete a language model provider and its key',
      tag: PROVIDERS,
      scope: 'llm:write',
      handler: async ({ params }, context) => {
        await context.llm.delete(params['providerId'] ?? '');
        return { data: { status: 'success' } };
      },
    }),
  ];
}
