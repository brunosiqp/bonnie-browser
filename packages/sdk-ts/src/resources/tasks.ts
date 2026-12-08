import { Resource, path, unwrap, type HttpClient, type RequestOptions } from '../core.js';
import { BonnieError } from '../errors.js';
import type {
  Task,
  TaskCreateParams,
  TaskExecution,
  TaskExecutionList,
  TaskGenerateParams,
  TaskGeneration,
  TaskList,
  TaskRunParams,
  TaskRunResult,
  TaskRunV2,
  TaskRunV2Params,
  TaskVersion,
  TaskVersionParams,
} from '../types.js';

const FINAL_RUN_STATES = new Set(['success', 'failure', 'timeout', 'cancelled']);

export interface WaitForRunOptions extends RequestOptions {
  /** Milliseconds between status checks. Defaults to 1000. */
  pollInterval?: number;
  /** Milliseconds before giving up. Defaults to 600000. */
  waitTimeout?: number;
}

export class TaskVersions extends Resource {
  /** Versions of a task, newest last. */
  async list(taskId: string, options?: RequestOptions): Promise<{ taskId: string; versions: TaskVersion[] }> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}/versions`, { options }));
  }

  /** The latest deployed version. */
  async latest(taskId: string, options?: RequestOptions): Promise<TaskVersion> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}/latest`, { options }));
  }

  async retrieve(taskId: string, version: string, options?: RequestOptions): Promise<TaskVersion> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}/${version}`, { options }));
  }

  /** Updates the code or settings of an existing version. */
  async update(taskId: string, version: string, params: TaskVersionParams, options?: RequestOptions): Promise<TaskVersion> {
    return unwrap(await this.http.post(path`/v1/task/${taskId}/${version}`, { body: params, options }));
  }

  async delete(taskId: string, version: string, options?: RequestOptions): Promise<{ success: boolean; message: string }> {
    return unwrap(await this.http.delete(path`/v1/task/${taskId}/${version}`, { options }));
  }
}

export class TaskDraft extends Resource {
  async retrieve(taskId: string, options?: RequestOptions): Promise<TaskVersion> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}/draft`, { options }));
  }

  /** Saves the working copy of a task without deploying it. */
  async save(taskId: string, params: TaskVersionParams & { code: string }, options?: RequestOptions): Promise<TaskVersion> {
    return unwrap(await this.http.post(path`/v1/task/${taskId}/draft`, { body: params, options }));
  }
}

export class TaskExecutions extends Resource {
  async list(
    taskId: string,
    params: { page?: number; limit?: number; status?: string; version?: string } = {},
    options?: RequestOptions,
  ): Promise<TaskExecutionList> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}/executions`, { query: params, options }));
  }

  async retrieve(taskId: string, executionId: string, options?: RequestOptions): Promise<TaskExecution> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}/executions/${executionId}`, { options }));
  }
}

/** The run-oriented task interface (`/v2/tasks`). */
export class TasksV2 extends Resource {
  /** Starts a run. With `sync: true` the answer already carries the final state. */
  run(taskId: string, params: TaskRunV2Params = {}, options?: RequestOptions): Promise<TaskRunV2> {
    return this.http.post(path`/v2/tasks/${taskId}/run`, {
      body: { input_params: {}, ...params },
      options,
    });
  }

  runStatus(runId: string, options?: RequestOptions): Promise<TaskRunV2> {
    return this.http.get(path`/v2/tasks/runs/${runId}/status`, { options });
  }

  /** Polls a run until it reaches a final state. */
  async waitForRun(runId: string, options: WaitForRunOptions = {}): Promise<TaskRunV2> {
    const { pollInterval = 1000, waitTimeout = 600_000, ...request } = options;
    const deadline = Date.now() + waitTimeout;
    for (;;) {
      const run = await this.runStatus(runId, request);
      if (FINAL_RUN_STATES.has(run.status)) return run;
      if (Date.now() >= deadline) throw new BonnieError('Timed out waiting for the task run to finish.', { body: run });
      if (request.signal?.aborted) throw new BonnieError('The wait was aborted.');
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
  }

  /** Generates a task from a natural-language description. */
  generate(params: TaskGenerateParams, options?: RequestOptions): Promise<TaskGeneration> {
    return this.http.post('/v2/tasks/generate', { body: params, options });
  }

  generationStatus(taskId: string, options?: RequestOptions): Promise<TaskGeneration> {
    return this.http.get(path`/v2/tasks/${taskId}/generation-status`, { options });
  }
}

/** Stored tasks: reusable automations with versions, drafts and executions. */
export class Tasks extends Resource {
  readonly versions: TaskVersions;
  readonly draft: TaskDraft;
  readonly executions: TaskExecutions;
  readonly v2: TasksV2;

  constructor(http: HttpClient) {
    super(http);
    this.versions = new TaskVersions(http);
    this.draft = new TaskDraft(http);
    this.executions = new TaskExecutions(http);
    this.v2 = new TasksV2(http);
  }

  async create(params: TaskCreateParams, options?: RequestOptions): Promise<Task> {
    return unwrap(await this.http.post('/v1/task', { body: { language: 'typescript', ...params }, options }));
  }

  async list(params: { page?: number; limit?: number } = {}, options?: RequestOptions): Promise<TaskList> {
    return unwrap(await this.http.get('/v1/task', { query: params, options }));
  }

  async retrieve(taskId: string, options?: RequestOptions): Promise<Task> {
    return unwrap(await this.http.get(path`/v1/task/${taskId}`, { options }));
  }

  async update(taskId: string, params: { name?: string; description?: string }, options?: RequestOptions): Promise<Task> {
    return unwrap(await this.http.put(path`/v1/task/${taskId}`, { body: params, options }));
  }

  async delete(taskId: string, options?: RequestOptions): Promise<{ success: boolean; message: string }> {
    return unwrap(await this.http.delete(path`/v1/task/${taskId}`, { options }));
  }

  /** Deploys the draft (or the given code) as a new version. */
  async deploy(taskId: string, params: TaskVersionParams = {}, options?: RequestOptions): Promise<TaskVersion> {
    return unwrap(await this.http.post(path`/v1/task/${taskId}/deploy`, { body: params, options }));
  }

  /** Runs a task by id. */
  async run(params: TaskRunParams, options?: RequestOptions): Promise<TaskRunResult> {
    return unwrap(await this.http.post('/v1/task/run', { body: params, options }));
  }

  /** Runs the latest version of a task by name. */
  async runByName(
    taskName: string,
    params: Omit<TaskRunParams, 'taskId' | 'version'> = {},
    options?: RequestOptions,
  ): Promise<TaskRunResult> {
    return unwrap(await this.http.post(path`/v1/task/run/${taskName}`, { body: params, options }));
  }
}
