import { z } from 'zod';
import { ApiError } from '../../errors.js';
import { SessionConfigSchema } from '../../schema/session-config.js';
import {
  TaskDefinitionSchema,
  TaskScheduleSchema,
  TaskStepSchema,
  type SiteActionRecord,
  type TaskExecutionRecord,
  type TaskRecord,
  type TaskVersionRecord,
} from '../../tasks/model.js';
import type { RunOptions } from '../../tasks/service.js';
import { requireScope } from '../auth.js';
import { defineRoute, type ApiContext, type RouteDefinition } from '../route.js';

const TASKS = 'Tasks';
const TOOLS = 'Tools';
const SITE_ACTIONS = 'Site actions';

const taskName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, 'may only contain letters, digits, spaces, dots, dashes and underscores').max(120);

const TaskCreateSchema = z.object({
  name: taskName,
  description: z.string().max(2000).optional(),
  definition: TaskDefinitionSchema,
  schedule: TaskScheduleSchema.optional(),
  /** Publish the definition as version 1 right away. Defaults to true. */
  deploy: z.boolean().optional(),
});

const TaskUpdateSchema = z.object({
  name: taskName.optional(),
  description: z.string().max(2000).nullable().optional(),
  /** A new definition is published as the next version and deployed. */
  definition: TaskDefinitionSchema.optional(),
  schedule: TaskScheduleSchema.nullable().optional(),
});

const RunSchema = z.object({
  input: z.record(z.string(), z.unknown()).optional(),
  session_id: z.string().optional(),
  session: SessionConfigSchema.optional(),
  secret_values: z.record(z.string(), z.string().min(1)).optional(),
  secret_domains: z.array(z.string().min(1).max(253)).max(20).optional(),
  /** Answer right away with the execution id instead of waiting for the result. */
  async: z.boolean().optional(),
});
type RunBody = z.infer<typeof RunSchema>;

const AdHocRunSchema = RunSchema.extend({
  task_id: z.string().optional(),
  name: z.string().optional(),
  version: z.number().int().min(1).optional(),
  definition: TaskDefinitionSchema.optional(),
});

const SiteActionSchema = z.object({
  host: z.string().min(1).max(253),
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).max(120),
  description: z.string().max(2000).optional(),
  input_schema: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(TaskStepSchema).min(1).max(200),
});

const ExecuteCodeSchema = z.object({
  code: z.string().min(1).max(200_000),
  input: z.unknown().optional(),
  /** Seconds. */
  timeout: z.number().min(0.1).max(600).optional(),
});

function task(record: TaskRecord): Record<string, unknown> {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    latest_version: record.latestVersion || null,
    deployed_version: record.deployedVersion,
    has_draft: record.draft !== null,
    schedule: record.schedule,
    next_run_at: record.nextRunAt,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function version(record: TaskVersionRecord, deployed: number | null): Record<string, unknown> {
  return {
    task_id: record.taskId,
    version: record.version,
    deployed: record.version === deployed,
    definition: record.definition,
    created_at: record.createdAt,
  };
}

function execution(record: TaskExecutionRecord): Record<string, unknown> {
  return {
    id: record.id,
    task_id: record.taskId,
    task_name: record.taskName,
    version: record.version,
    status: record.status,
    trigger: record.trigger,
    input: record.input,
    output: record.output,
    error: record.error,
    steps: record.steps,
    session_id: record.sessionId,
    started_at: record.startedAt,
    ended_at: record.endedAt,
  };
}

function siteAction(record: SiteActionRecord): Record<string, unknown> {
  return {
    id: record.id,
    host: record.host,
    name: record.name,
    description: record.description,
    input_schema: record.input_schema,
    steps: record.steps,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function runOptions(body: RunBody | undefined, apiKeyId: string | null): RunOptions {
  return {
    input: body?.input,
    sessionId: body?.session_id,
    session: body?.session,
    secretValues: body?.secret_values,
    secretDomains: body?.secret_domains,
    apiKeyId,
  };
}

function versionParam(params: Record<string, string>): number {
  const raw = (params['taskVersion'] ?? '').replace(/^v/i, '');
  if (!/^\d{1,9}$/.test(raw) || Number(raw) < 1) throw ApiError.notFound('Task version not found.');
  return Number(raw);
}

async function settle(
  context: ApiContext,
  started: { executionId: string; done: Promise<TaskExecutionRecord> },
  background: boolean | undefined,
): Promise<Record<string, unknown>> {
  if (background) {
    started.done.catch(() => undefined);
    const record = context.tasks.getExecution(started.executionId);
    return { data: { id: started.executionId, status: record?.status ?? 'running', session_id: record?.sessionId ?? null } };
  }
  return { data: execution(await started.done) };
}

function notImplemented(method: 'GET' | 'POST', path: string, summary: string): RouteDefinition {
  return defineRoute({
    method,
    path,
    summary: `${summary} (not implemented)`,
    tag: TASKS,
    scope: 'tasks:write',
    handler: () => {
      throw new ApiError(501, `${method} ${path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')} is not implemented on this platform.`);
    },
  });
}

export function taskRoutes(): RouteDefinition[] {
  const id = (params: Record<string, string>): string => params['taskId'] ?? '';
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/task',
      summary: 'Create a task',
      tag: TASKS,
      scope: 'tasks:write',
      body: TaskCreateSchema,
      handler: ({ body }, context) => ({ data: task(context.tasks.create(body)) }),
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task',
      summary: 'List tasks',
      tag: TASKS,
      scope: 'tasks:read',
      handler: (_request, context) => {
        const items = context.tasks.list().map(task);
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/task/run',
      summary: 'Run a stored task, or a definition sent with the request',
      tag: TASKS,
      scope: 'tasks:run',
      body: AdHocRunSchema,
      handler: async ({ body, key }, context) => {
        const options = runOptions(body, key?.id ?? null);
        if (body.definition) return settle(context, await context.tasks.runDefinition(body.definition, options), body.async);
        const reference = body.task_id ?? body.name;
        if (!reference) throw ApiError.badRequest('Send task_id, name or definition.');
        return settle(context, await context.tasks.run(reference, { ...options, version: body.version }), body.async);
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/task/run/:taskName',
      summary: 'Run the deployed version of a task, by name',
      tag: TASKS,
      scope: 'tasks:run',
      body: RunSchema.optional(),
      handler: async ({ params, body, key }, context) =>
        settle(context, await context.tasks.run(params['taskName'] ?? '', runOptions(body, key?.id ?? null)), body?.async),
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId',
      summary: 'Get a task',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => ({ data: task(context.tasks.require(id(params))) }),
    }),
    defineRoute({
      method: 'PUT',
      path: '/v1/task/:taskId',
      summary: 'Update a task',
      tag: TASKS,
      scope: 'tasks:write',
      body: TaskUpdateSchema,
      handler: ({ params, body }, context) => ({ data: task(context.tasks.update(id(params), body)) }),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/task/:taskId',
      summary: 'Delete a task with its versions and history',
      tag: TASKS,
      scope: 'tasks:write',
      handler: ({ params }, context) => {
        context.tasks.delete(id(params));
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId/versions',
      summary: 'List the versions of a task',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const record = context.tasks.require(id(params));
        const items = context.tasks.listVersions(record.id).map((item) => version(item, record.deployedVersion));
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId/latest',
      summary: 'Get the latest version of a task',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const record = context.tasks.require(id(params));
        return { data: version(context.tasks.latestVersion(record.id), record.deployedVersion) };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId/draft',
      summary: 'Get the draft of a task',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const record = context.tasks.require(id(params));
        if (!record.draft) throw ApiError.notFound('The task has no draft.');
        return { data: { task_id: record.id, definition: record.draft, updated_at: record.updatedAt } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/task/:taskId/draft',
      summary: 'Save the draft of a task',
      tag: TASKS,
      scope: 'tasks:write',
      body: z.object({ definition: TaskDefinitionSchema }),
      handler: ({ params, body }, context) => ({ data: task(context.tasks.saveDraft(id(params), body.definition)) }),
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/task/:taskId/deploy',
      summary: 'Publish the draft as a new version, or deploy an existing version',
      tag: TASKS,
      scope: 'tasks:write',
      body: z.object({ version: z.number().int().min(1).optional() }).optional(),
      handler: ({ params, body }, context) => ({ data: task(context.tasks.deploy(id(params), body?.version)) }),
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId/executions',
      summary: 'Execution history of a task, newest first',
      tag: TASKS,
      scope: 'tasks:read',
      query: z.object({ limit: z.coerce.number().int().min(1).max(1000).optional() }),
      handler: ({ params, query }, context) => {
        const items = context.tasks.listExecutions(id(params), query.limit).map(execution);
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId/executions/:executionId',
      summary: 'Get one execution of a task',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const record = context.tasks.require(id(params));
        const found = context.tasks.getExecution(params['executionId'] ?? '');
        if (!found || found.taskId !== record.id) throw ApiError.notFound('Execution not found.');
        return { data: execution(found) };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/task/:taskId/:taskVersion',
      summary: 'Get a version of a task',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const record = context.tasks.require(id(params));
        return { data: version(context.tasks.getVersion(record.id, versionParam(params)), record.deployedVersion) };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/task/:taskId/:taskVersion',
      summary: 'Run a specific version of a task',
      tag: TASKS,
      scope: 'tasks:run',
      body: RunSchema.optional(),
      handler: async ({ params, body, key }, context) =>
        settle(
          context,
          await context.tasks.run(id(params), { ...runOptions(body, key?.id ?? null), version: versionParam(params) }),
          body?.async,
        ),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/task/:taskId/:taskVersion',
      summary: 'Delete a version of a task',
      tag: TASKS,
      scope: 'tasks:write',
      handler: ({ params }, context) => {
        context.tasks.deleteVersion(id(params), versionParam(params));
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v2/tasks/:taskId/run',
      summary: 'Start a run of a task and answer with its id',
      tag: TASKS,
      scope: 'tasks:run',
      body: RunSchema.optional(),
      handler: async ({ params, body, key }, context) => {
        const started = await context.tasks.run(id(params), runOptions(body, key?.id ?? null));
        started.done.catch(() => undefined);
        return { data: { runId: started.executionId, status: 'running' } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v2/tasks/runs/:runId/status',
      summary: 'Status and result of a run',
      tag: TASKS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const found = context.tasks.getExecution(params['runId'] ?? '');
        if (!found) throw ApiError.notFound('Run not found.');
        return { data: { runId: found.id, ...execution(found) } };
      },
    }),
    notImplemented('POST', '/v2/tasks/generate', 'Generate a task definition from a description'),
    notImplemented('GET', '/v2/tasks/:taskId/generation-status', 'Status of a task generation'),

    defineRoute({
      method: 'POST',
      path: '/v1/tools/execute-code',
      summary: 'Run JavaScript in a restricted sandbox with a `page` bound to a session',
      tag: TOOLS,
      scope: 'tools:use',
      query: z.object({ sessionId: z.string().optional() }),
      body: ExecuteCodeSchema,
      handler: async ({ query, body, key }, context) => {
        if (query.sessionId) requireScope(key, 'sessions:control');
        const result = await context.tasks.executeCode({
          code: body.code,
          input: body.input,
          sessionId: query.sessionId,
          timeoutMs: body.timeout !== undefined ? Math.round(body.timeout * 1000) : undefined,
          apiKeyId: key?.id ?? null,
        });
        return {
          data: {
            status: result.ok ? 'completed' : 'failed',
            result: result.result,
            ...(result.error ? { error: result.error } : {}),
            logs: result.logs,
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/site-actions',
      summary: 'Create or replace a reusable action of a site',
      tag: SITE_ACTIONS,
      scope: 'tasks:write',
      body: SiteActionSchema,
      handler: ({ body }, context) => ({ data: siteAction(context.tasks.saveSiteAction(body)) }),
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/site-actions',
      summary: 'List site actions',
      tag: SITE_ACTIONS,
      scope: 'tasks:read',
      query: z.object({ host: z.string().max(253).optional() }),
      handler: ({ query }, context) => {
        const items = context.tasks.listSiteActions(query.host).map(siteAction);
        return { data: { count: items.length, items } };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/v1/site-actions/:actionId',
      summary: 'Get a site action',
      tag: SITE_ACTIONS,
      scope: 'tasks:read',
      handler: ({ params }, context) => {
        const found = context.tasks.getSiteAction(params['actionId'] ?? '');
        if (!found) throw ApiError.notFound('Site action not found.');
        return { data: siteAction(found) };
      },
    }),
    defineRoute({
      method: 'DELETE',
      path: '/v1/site-actions/:actionId',
      summary: 'Delete a site action',
      tag: SITE_ACTIONS,
      scope: 'tasks:write',
      handler: ({ params }, context) => {
        context.tasks.deleteSiteAction(params['actionId'] ?? '');
        return { data: { status: 'success' } };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/site-actions/:actionId/run',
      summary: 'Run a site action in a session that is on the site',
      tag: SITE_ACTIONS,
      scope: 'tasks:run',
      query: z.object({ sessionId: z.string().min(1) }),
      body: z.object({ params: z.record(z.string(), z.unknown()).optional() }).optional(),
      handler: async ({ params, query, body }, context) => ({
        data: execution(await context.tasks.runSiteAction(params['actionId'] ?? '', query.sessionId, body?.params)),
      }),
    }),
  ];
}
