import type { InterventionRegistry } from '../agent/interventions.js';
import { formatSchemaIssues, validateJsonSchema } from '../agent/json-schema.js';
import type { LlmRegistry } from '../agent/llm-registry.js';
import type { LlmProvider } from '../agent/llm.js';
import { parseJson, text, textOrNull, type Db, type EventSink, type SqlRow } from '../automation/db.js';
import { PageDriver } from '../automation/page-driver.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { ApiError } from '../errors.js';
import type { IdentityService } from '../identities/service.js';
import type { SessionConfig } from '../schema/session-config.js';
import { newId, nowIso } from '../util/ids.js';
import { nextCronTime } from './cron.js';
import {
  ensureTaskSchema,
  type ExecutionStatus,
  type SiteActionRecord,
  type StepLogEntry,
  type TaskDefinition,
  type TaskExecutionRecord,
  type TaskRecord,
  type TaskSchedule,
  type TaskStep,
  type TaskVersionRecord,
} from './model.js';
import { renderDeep, sandboxPageOperations, StepRunner } from './runner.js';
import { runSandboxed, type SandboxResult } from './sandbox.js';

export interface TaskServiceOptions {
  db: Db;
  engine: SessionEngine;
  llm: LlmRegistry;
  identities: IdentityService;
  interventions: InterventionRegistry;
  events: EventSink;
  /** How often due schedules are looked for. Defaults to 20 seconds. */
  schedulerIntervalMs?: number;
}

export interface RunOptions {
  input?: Record<string, unknown>;
  /** Run in this session instead of starting one. */
  sessionId?: string;
  /** Session configuration for a session started for the run; overrides the one of the definition. */
  session?: SessionConfig;
  /** Values the steps can type as `<secret>NAME</secret>`. Never stored. */
  secretValues?: Record<string, string>;
  secretDomains?: string[];
  trigger?: string;
  apiKeyId?: string | null;
}

export interface StartedExecution {
  executionId: string;
  done: Promise<TaskExecutionRecord>;
}

function maskDeep<T>(mask: (value: string) => string, value: T): T {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(mask(JSON.stringify(value))) as T;
  } catch {
    return value;
  }
}

/**
 * Tasks: versioned definitions, runs, their history and the scheduler, plus
 * the reusable site actions and the sandboxed code tool.
 */
export class TaskService {
  private readonly db: Db;
  private readonly engine: SessionEngine;
  private readonly llm: LlmRegistry;
  private readonly identities: IdentityService;
  private readonly interventions: InterventionRegistry;
  private readonly events: EventSink;
  private readonly intervalMs: number;
  private readonly active = new Map<string, Promise<TaskExecutionRecord>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(options: TaskServiceOptions) {
    this.db = options.db;
    this.engine = options.engine;
    this.llm = options.llm;
    this.identities = options.identities;
    this.interventions = options.interventions;
    this.events = options.events;
    this.intervalMs = options.schedulerIntervalMs ?? 20_000;
    ensureTaskSchema(this.db);
    // Runs interrupted by a restart can never finish.
    this.db.run("UPDATE task_executions SET status = 'failed', error = 'The platform restarted.', ended_at = ? WHERE status = 'running'", nowIso());
  }

  // ------------------------------------------------------------------- tasks

  private toTask(row: SqlRow): TaskRecord {
    return {
      id: text(row['id']),
      name: text(row['name']),
      description: textOrNull(row['description']),
      draft: parseJson<TaskDefinition | null>(row['draft'], null),
      latestVersion: Number(row['latest_version'] ?? 0),
      deployedVersion: row['deployed_version'] == null ? null : Number(row['deployed_version']),
      schedule: parseJson<TaskSchedule | null>(row['schedule'], null),
      nextRunAt: textOrNull(row['next_run_at']),
      createdAt: text(row['created_at']),
      updatedAt: text(row['updated_at']),
    };
  }

  list(): TaskRecord[] {
    return this.db.all('SELECT * FROM tasks ORDER BY created_at, id').map((row) => this.toTask(row));
  }

  /** Finds a task by id or by name. */
  get(idOrName: string): TaskRecord | undefined {
    const row = this.db.get('SELECT * FROM tasks WHERE id = ? OR name = ?', idOrName, idOrName);
    return row ? this.toTask(row) : undefined;
  }

  require(idOrName: string): TaskRecord {
    const task = this.get(idOrName);
    if (!task) throw ApiError.notFound('Task not found.');
    return task;
  }

  private nextRun(schedule: TaskSchedule | null | undefined, after = new Date()): string | null {
    if (!schedule || schedule.enabled === false) return null;
    return nextCronTime(schedule.cron, after)?.toISOString() ?? null;
  }

  /** Creates a task. With `deploy` (the default) the definition becomes version 1 and is deployed. */
  create(input: { name: string; description?: string; definition: TaskDefinition; schedule?: TaskSchedule; deploy?: boolean }): TaskRecord {
    if (this.get(input.name)) throw ApiError.conflict(`A task named "${input.name}" already exists.`);
    const id = newId();
    const now = nowIso();
    this.db.run(
      'INSERT INTO tasks (id, name, description, draft, schedule, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.name,
      input.description ?? null,
      JSON.stringify(input.definition),
      input.schedule ? JSON.stringify(input.schedule) : null,
      this.nextRun(input.schedule),
      now,
      now,
    );
    if (input.deploy !== false) this.deploy(id);
    return this.require(id);
  }

  update(idOrName: string, patch: { name?: string; description?: string | null; definition?: TaskDefinition; schedule?: TaskSchedule | null }): TaskRecord {
    const task = this.require(idOrName);
    if (patch.name && patch.name !== task.name && this.get(patch.name)) throw ApiError.conflict(`A task named "${patch.name}" already exists.`);
    const schedule = patch.schedule === undefined ? task.schedule : patch.schedule;
    this.db.run(
      'UPDATE tasks SET name = ?, description = ?, schedule = ?, next_run_at = ?, updated_at = ? WHERE id = ?',
      patch.name ?? task.name,
      patch.description === undefined ? task.description : patch.description,
      schedule ? JSON.stringify(schedule) : null,
      patch.schedule === undefined ? task.nextRunAt : this.nextRun(schedule),
      nowIso(),
      task.id,
    );
    if (patch.definition) {
      this.saveDraft(task.id, patch.definition);
      this.deploy(task.id);
    }
    return this.require(task.id);
  }

  delete(idOrName: string): void {
    const task = this.require(idOrName);
    this.db.run('DELETE FROM task_versions WHERE task_id = ?', task.id);
    this.db.run('DELETE FROM task_executions WHERE task_id = ?', task.id);
    this.db.run('DELETE FROM tasks WHERE id = ?', task.id);
  }

  // ---------------------------------------------------------------- versions

  private toVersion(row: SqlRow): TaskVersionRecord {
    return {
      taskId: text(row['task_id']),
      version: Number(row['version']),
      definition: parseJson<TaskDefinition>(row['definition'], { steps: [] }),
      createdAt: text(row['created_at']),
    };
  }

  listVersions(idOrName: string): TaskVersionRecord[] {
    const task = this.require(idOrName);
    return this.db.all('SELECT * FROM task_versions WHERE task_id = ? ORDER BY version', task.id).map((row) => this.toVersion(row));
  }

  getVersion(idOrName: string, version: number): TaskVersionRecord {
    const task = this.require(idOrName);
    const row = this.db.get('SELECT * FROM task_versions WHERE task_id = ? AND version = ?', task.id, version);
    if (!row) throw ApiError.notFound('Task version not found.');
    return this.toVersion(row);
  }

  latestVersion(idOrName: string): TaskVersionRecord {
    const task = this.require(idOrName);
    if (task.latestVersion === 0) throw ApiError.notFound('The task has no published version.');
    return this.getVersion(task.id, task.latestVersion);
  }

  saveDraft(idOrName: string, definition: TaskDefinition): TaskRecord {
    const task = this.require(idOrName);
    this.db.run('UPDATE tasks SET draft = ?, updated_at = ? WHERE id = ?', JSON.stringify(definition), nowIso(), task.id);
    return this.require(task.id);
  }

  /**
   * Without a version: publishes the draft as a new version and deploys it.
   * With a version: makes that existing version the deployed one (a rollback).
   */
  deploy(idOrName: string, version?: number): TaskRecord {
    const task = this.require(idOrName);
    let deployed = version;
    if (deployed === undefined) {
      if (!task.draft) throw ApiError.badRequest('The task has no draft to deploy.');
      deployed = task.latestVersion + 1;
      this.db.run(
        'INSERT INTO task_versions (task_id, version, definition, created_at) VALUES (?, ?, ?, ?)',
        task.id,
        deployed,
        JSON.stringify(task.draft),
        nowIso(),
      );
    } else {
      this.getVersion(task.id, deployed);
    }
    this.db.run(
      'UPDATE tasks SET latest_version = MAX(latest_version, ?), deployed_version = ?, updated_at = ? WHERE id = ?',
      deployed,
      deployed,
      nowIso(),
      task.id,
    );
    return this.require(task.id);
  }

  deleteVersion(idOrName: string, version: number): void {
    const task = this.require(idOrName);
    this.getVersion(task.id, version);
    if (task.deployedVersion === version) throw ApiError.conflict('The deployed version cannot be deleted. Deploy another version first.');
    this.db.run('DELETE FROM task_versions WHERE task_id = ? AND version = ?', task.id, version);
  }

  // -------------------------------------------------------------- executions

  private toExecution(row: SqlRow): TaskExecutionRecord {
    return {
      id: text(row['id']),
      taskId: textOrNull(row['task_id']),
      taskName: textOrNull(row['task_name']),
      version: row['version'] == null ? null : Number(row['version']),
      status: text(row['status']) as ExecutionStatus,
      trigger: text(row['trigger']),
      input: parseJson<unknown>(row['input'], null),
      output: parseJson<unknown>(row['output'], null),
      error: textOrNull(row['error']),
      steps: parseJson<StepLogEntry[]>(row['steps'], []),
      sessionId: textOrNull(row['session_id']),
      startedAt: text(row['started_at']),
      endedAt: textOrNull(row['ended_at']),
    };
  }

  getExecution(id: string): TaskExecutionRecord | undefined {
    const row = this.db.get('SELECT * FROM task_executions WHERE id = ?', id);
    return row ? this.toExecution(row) : undefined;
  }

  listExecutions(idOrName: string, limit = 100): TaskExecutionRecord[] {
    const task = this.require(idOrName);
    return this.db
      .all('SELECT * FROM task_executions WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?', task.id, Math.max(1, Math.min(limit, 1000)))
      .map((row) => this.toExecution(row));
  }

  /** Starts the deployed version of a task (or the given version). */
  async run(idOrName: string, options: RunOptions & { version?: number } = {}): Promise<StartedExecution> {
    const task = this.require(idOrName);
    const version = options.version ?? task.deployedVersion ?? undefined;
    if (version === undefined) throw ApiError.badRequest('The task has no deployed version.');
    const { definition } = this.getVersion(task.id, version);
    return this.start(definition, options, { id: task.id, name: task.name, version });
  }

  /** Starts a definition that is not stored as a task. */
  runDefinition(definition: TaskDefinition, options: RunOptions = {}): Promise<StartedExecution> {
    return this.start(definition, options, null);
  }

  private async start(
    definition: TaskDefinition,
    options: RunOptions,
    task: { id: string; name: string; version: number } | null,
  ): Promise<StartedExecution> {
    const input = options.input ?? {};
    if (definition.input_schema) {
      const issues = validateJsonSchema(definition.input_schema, input);
      if (issues.length) throw ApiError.badRequest(`The input does not match the input schema: ${formatSchemaIssues(issues)}`);
    }

    let session: ManagedSession;
    let owned = false;
    if (options.sessionId) {
      session = this.engine.requireReady(options.sessionId);
    } else {
      const config = options.session ?? definition.session ?? {};
      const tags = [...new Set([...(config.session?.tags ?? []), 'bonnie:task'])];
      session = await this.engine.create({ ...config, session: { ...config.session, tags } }, { apiKeyId: options.apiKeyId ?? null });
      owned = true;
    }
    const controller = session.controller;
    if (!controller) throw new ApiError(500, 'The session did not start.');
    const scope = this.identities.scopeFor(session.id);
    const driver = new PageDriver(controller, { scope });
    const mask = (value: string): string => scope.mask(value);

    try {
      const secrets = Object.entries(options.secretValues ?? {});
      if (secrets.length) {
        let domains = options.secretDomains;
        if (!domains?.length) {
          const base = definition.start_url && /^https?:/i.test(definition.start_url) ? definition.start_url : await driver.url();
          const host = /^https?:/i.test(base) ? new URL(base).hostname : '';
          if (!host) throw ApiError.badRequest('secret_values need secret_domains, an absolute start_url or a session that is already on the target site.');
          domains = [host];
        }
        for (const [name, value] of secrets) {
          try {
            scope.register({ name, value, domains });
          } catch (error) {
            throw ApiError.badRequest(error instanceof Error ? error.message : 'Invalid secret.');
          }
        }
      }
    } catch (error) {
      if (owned) await this.engine.terminate(session.id, 'task_failed');
      throw error;
    }

    const executionId = newId();
    this.db.run(
      "INSERT INTO task_executions (id, task_id, task_name, version, status, trigger, input, session_id, started_at) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?)",
      executionId,
      task?.id ?? null,
      task?.name ?? null,
      task?.version ?? null,
      options.trigger ?? 'api',
      JSON.stringify(maskDeep(mask, input)),
      session.id,
      nowIso(),
    );

    let provider: LlmProvider | null | undefined;
    const variables: Record<string, unknown> = { input };
    const runner = new StepRunner({
      driver,
      scope,
      sessionId: session.id,
      variables,
      model: definition.model,
      agentFallback: definition.agent_fallback !== false,
      interventions: this.interventions,
      provider: async () => {
        if (provider === undefined) {
          provider = this.llm.hasProvider(definition.provider) ? await this.llm.resolve(definition.provider) : null;
        }
        return provider;
      },
      siteAction: (name, host) => this.findSiteAction(name, host),
      recover: () => this.identities.recoverSession(session.id),
      cancelled: () => this.engine.get(session.id)?.phase !== 'ready',
    });

    const done = (async (): Promise<TaskExecutionRecord> => {
      let status: ExecutionStatus = 'completed';
      let output: unknown = null;
      let error: string | null = null;
      try {
        if (definition.start_url) await driver.goto(String(renderDeep(definition.start_url, variables)));
        this.engine.touch(session.id);
        await runner.run(definition.steps);
        const { input: _input, ...produced } = variables;
        output = maskDeep(mask, definition.output === undefined ? produced : renderDeep(definition.output, variables));
        if (definition.output_schema) {
          const issues = validateJsonSchema(definition.output_schema, output);
          if (issues.length) throw new Error(`The output does not match the output schema: ${formatSchemaIssues(issues)}`);
        }
      } catch (failure) {
        status = 'failed';
        error = mask(failure instanceof Error ? failure.message : String(failure));
      }
      this.db.run(
        'UPDATE task_executions SET status = ?, output = ?, error = ?, steps = ?, ended_at = ? WHERE id = ?',
        status,
        JSON.stringify(status === 'completed' ? output : null),
        error,
        JSON.stringify(runner.log),
        nowIso(),
        executionId,
      );
      if (owned) await this.engine.terminate(session.id, 'task_finished');
      this.active.delete(executionId);
      this.events.publish(status === 'completed' ? 'task.completed' : 'task.failed', {
        execution_id: executionId,
        task_id: task?.id ?? null,
        session_id: session.id,
        ...(error ? { error } : {}),
      });
      return this.getExecution(executionId) as TaskExecutionRecord;
    })();
    this.active.set(executionId, done);
    return { executionId, done };
  }

  /** Settles when every run in flight has finished. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.active.values()]);
  }

  // --------------------------------------------------------------- scheduler

  /** Starts every task whose schedule is due at `now`. Returns the ids of the executions started. */
  async tick(now = new Date()): Promise<string[]> {
    const started: string[] = [];
    const due = this.db
      .all('SELECT * FROM tasks WHERE next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at', now.toISOString())
      .map((row) => this.toTask(row));
    for (const task of due) {
      this.db.run('UPDATE tasks SET next_run_at = ? WHERE id = ?', this.nextRun(task.schedule, now), task.id);
      const running = this.db.get("SELECT COUNT(*) AS n FROM task_executions WHERE task_id = ? AND status = 'running'", task.id);
      if (Number(running?.['n'] ?? 0) > 0) continue;
      try {
        const execution = await this.run(task.id, { input: task.schedule?.input, trigger: 'schedule' });
        execution.done.catch(() => undefined);
        started.push(execution.executionId);
      } catch (error) {
        this.db.run(
          "INSERT INTO task_executions (id, task_id, task_name, version, status, trigger, error, started_at, ended_at) VALUES (?, ?, ?, ?, 'failed', 'schedule', ?, ?, ?)",
          newId(),
          task.id,
          task.name,
          task.deployedVersion,
          error instanceof Error ? error.message : String(error),
          nowIso(),
          nowIso(),
        );
      }
    }
    return started;
  }

  startScheduler(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.intervalMs);
    this.timer.unref();
  }

  stopScheduler(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ------------------------------------------------------------ site actions

  private toSiteAction(row: SqlRow): SiteActionRecord {
    return {
      id: text(row['id']),
      host: text(row['host']),
      name: text(row['name']),
      description: textOrNull(row['description']),
      input_schema: parseJson<Record<string, unknown> | null>(row['input_schema'], null),
      steps: parseJson<TaskStep[]>(row['steps'], []),
      createdAt: text(row['created_at']),
      updatedAt: text(row['updated_at']),
    };
  }

  listSiteActions(host?: string): SiteActionRecord[] {
    const all = this.db.all('SELECT * FROM site_actions ORDER BY host, name').map((row) => this.toSiteAction(row));
    return host ? all.filter((action) => action.host === host.toLowerCase()) : all;
  }

  getSiteAction(id: string): SiteActionRecord | undefined {
    const row = this.db.get('SELECT * FROM site_actions WHERE id = ?', id);
    return row ? this.toSiteAction(row) : undefined;
  }

  /** The action of that name for the host of the page. */
  findSiteAction(name: string, host: string): SiteActionRecord | undefined {
    const row = this.db.get('SELECT * FROM site_actions WHERE name = ? AND host = ?', name, host.toLowerCase());
    return row ? this.toSiteAction(row) : undefined;
  }

  /** Creates the action, or replaces the one with the same host and name. */
  saveSiteAction(input: { host: string; name: string; description?: string; input_schema?: Record<string, unknown>; steps: TaskStep[] }): SiteActionRecord {
    const host = input.host.trim().toLowerCase();
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) throw ApiError.badRequest('host must be a host name, optionally with a port.');
    const existing = this.findSiteAction(input.name, host);
    const id = existing?.id ?? newId();
    const now = nowIso();
    this.db.run(
      `INSERT INTO site_actions (id, host, name, description, input_schema, steps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(host, name) DO UPDATE SET description = excluded.description, input_schema = excluded.input_schema,
         steps = excluded.steps, updated_at = excluded.updated_at`,
      id,
      host,
      input.name,
      input.description ?? null,
      input.input_schema ? JSON.stringify(input.input_schema) : null,
      JSON.stringify(input.steps),
      now,
      now,
    );
    return this.getSiteAction(id) as SiteActionRecord;
  }

  deleteSiteAction(id: string): void {
    if (this.db.run('DELETE FROM site_actions WHERE id = ?', id) === 0) throw ApiError.notFound('Site action not found.');
  }

  /** Runs a site action in a session that is already on the site. */
  async runSiteAction(id: string, sessionId: string, params: Record<string, unknown> = {}): Promise<TaskExecutionRecord> {
    const action = this.getSiteAction(id);
    if (!action) throw ApiError.notFound('Site action not found.');
    if (action.input_schema) {
      const issues = validateJsonSchema(action.input_schema, params);
      if (issues.length) throw ApiError.badRequest(`The parameters do not match the input schema: ${formatSchemaIssues(issues)}`);
    }
    const started = await this.start({ steps: action.steps }, { input: params, sessionId, trigger: `site_action:${action.name}` }, null);
    return started.done;
  }

  // -------------------------------------------------------------------- code

  /** Runs user code in the sandbox, with `page` bound to a session. */
  async executeCode(options: { code: string; sessionId?: string; input?: unknown; timeoutMs?: number; apiKeyId?: string | null }): Promise<SandboxResult> {
    let session: ManagedSession | undefined;
    let owned = false;
    if (options.sessionId) session = this.engine.requireReady(options.sessionId);
    else {
      session = await this.engine.create(
        {
          session: { recording: { active: false }, tags: ['bonnie:tool'], timeout: { max_duration: 15, idle_timeout: -1 } },
          browser: { headless: { active: true } },
        },
        { apiKeyId: options.apiKeyId ?? null },
      );
      owned = true;
    }
    try {
      const controller = session.controller;
      if (!controller) throw new ApiError(500, 'The session did not start.');
      const scope = this.identities.scopeFor(session.id);
      const result = await runSandboxed({
        code: options.code,
        input: options.input,
        operations: sandboxPageOperations(new PageDriver(controller, { scope }), scope),
        timeoutMs: options.timeoutMs,
      });
      return {
        ok: result.ok,
        result: maskDeep((value) => scope.mask(value), result.result),
        ...(result.error ? { error: scope.mask(result.error) } : {}),
        logs: result.logs.map((line) => scope.mask(line)),
      };
    } finally {
      if (owned) await this.engine.terminate(session.id, 'tool_finished');
    }
  }
}
