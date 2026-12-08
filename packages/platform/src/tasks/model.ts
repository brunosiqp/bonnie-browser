import { z } from 'zod';
import type { Db } from '../automation/db.js';
import type { Target } from '../automation/page-driver.js';
import { SessionConfigSchema, type SessionConfig } from '../schema/session-config.js';
import { parseCron } from './cron.js';

/** A CSS selector, or a selector / role object. */
export type TargetInput = string | Exclude<Target, { ref: number }>;

interface StepBase {
  /** What the step is meant to achieve, in plain words. Used when the step has to be repaired. */
  goal?: string;
  /** A failure of the step does not fail the run. */
  optional?: boolean;
  /** Variable that receives the result of the step. */
  as?: string;
}

export type TaskStep = StepBase &
  (
    | { action: 'navigate'; url: string }
    | { action: 'click'; target: TargetInput }
    | { action: 'fill'; target: TargetInput; text: string }
    | { action: 'select'; target: TargetInput; value: string }
    | { action: 'press'; key: string }
    | { action: 'wait'; ms?: number; target?: TargetInput; url?: string; timeout_ms?: number }
    | {
        action: 'extract';
        target: TargetInput;
        attribute?: string;
        fields?: Record<string, { selector?: string; attribute?: string }>;
        all?: boolean;
      }
    | { action: 'assert'; expression: string; message?: string }
    | { action: 'set'; value: unknown }
    | { action: 'if'; condition: string; then: TaskStep[]; else?: TaskStep[] }
    | { action: 'for_each'; items: string; item?: string; steps: TaskStep[] }
    | { action: 'agent'; prompt: string; max_steps?: number; output_schema?: Record<string, unknown> }
    | { action: 'code'; code: string; timeout_ms?: number }
    | { action: 'site_action'; name: string; params?: Record<string, unknown> }
  );

const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an identifier').max(64);
const text = z.string().max(20_000);
const expression = z.string().min(1).max(4000);

const TargetSchema = z.union([
  z.string().min(1).max(1000),
  z.object({ selector: z.string().min(1).max(1000), index: z.number().int().min(0).optional() }),
  z.object({
    role: z.string().min(1).max(60),
    name: z.string().max(300).optional(),
    exact: z.boolean().optional(),
    index: z.number().int().min(0).optional(),
  }),
]);

const base = { goal: z.string().max(1000).optional(), optional: z.boolean().optional(), as: name.optional() };

export const TaskStepSchema: z.ZodType<TaskStep> = z.lazy(() =>
  z.discriminatedUnion('action', [
    z.object({ ...base, action: z.literal('navigate'), url: text.min(1) }),
    z.object({ ...base, action: z.literal('click'), target: TargetSchema }),
    z.object({ ...base, action: z.literal('fill'), target: TargetSchema, text }),
    z.object({ ...base, action: z.literal('select'), target: TargetSchema, value: text }),
    z.object({ ...base, action: z.literal('press'), key: z.string().min(1).max(40) }),
    z.object({
      ...base,
      action: z.literal('wait'),
      ms: z.number().int().min(0).max(60_000).optional(),
      target: TargetSchema.optional(),
      url: text.optional(),
      timeout_ms: z.number().int().min(0).max(120_000).optional(),
    }),
    z.object({
      ...base,
      action: z.literal('extract'),
      target: TargetSchema,
      attribute: z.string().max(100).optional(),
      fields: z
        .record(z.string().max(100), z.object({ selector: z.string().max(1000).optional(), attribute: z.string().max(100).optional() }))
        .optional(),
      all: z.boolean().optional(),
    }),
    z.object({ ...base, action: z.literal('assert'), expression, message: z.string().max(500).optional() }),
    z.object({ ...base, action: z.literal('set'), value: z.unknown() }),
    z.object({
      ...base,
      action: z.literal('if'),
      condition: expression,
      then: z.array(TaskStepSchema).max(200),
      else: z.array(TaskStepSchema).max(200).optional(),
    }),
    z.object({
      ...base,
      action: z.literal('for_each'),
      items: expression,
      item: name.optional(),
      steps: z.array(TaskStepSchema).min(1).max(200),
    }),
    z.object({
      ...base,
      action: z.literal('agent'),
      prompt: text.min(1),
      max_steps: z.number().int().min(1).max(200).optional(),
      output_schema: z.record(z.string(), z.unknown()).optional(),
    }),
    z.object({
      ...base,
      action: z.literal('code'),
      code: z.string().min(1).max(200_000),
      timeout_ms: z.number().int().min(100).max(600_000).optional(),
    }),
    z.object({
      ...base,
      action: z.literal('site_action'),
      name: z.string().min(1).max(120),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
  ]),
);

export const CronExpressionSchema = z
  .string()
  .max(200)
  .refine(
    (value) => {
      try {
        parseCron(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'must be a five-field cron expression' },
  );

export const TaskScheduleSchema = z.object({
  /** Five fields, evaluated in UTC. */
  cron: CronExpressionSchema,
  enabled: z.boolean().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
});
export type TaskSchedule = z.infer<typeof TaskScheduleSchema>;

export interface TaskDefinition {
  /** Page opened before the first step. May use `{{ }}` templates. */
  start_url?: string;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  steps: TaskStep[];
  /** Shape of the result; strings are templates. Defaults to every variable set by the steps. */
  output?: unknown;
  /** Let the agent repair a deterministic step that fails. Defaults to true. */
  agent_fallback?: boolean;
  /** Language model provider used by agent steps and repairs. */
  provider?: string;
  model?: string;
  /** Configuration of the session started for a run. */
  session?: SessionConfig;
}

export const TaskDefinitionSchema: z.ZodType<TaskDefinition> = z.object({
  start_url: text.optional(),
  input_schema: z.record(z.string(), z.unknown()).optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(TaskStepSchema).min(1).max(500),
  output: z.unknown().optional(),
  agent_fallback: z.boolean().optional(),
  provider: z.string().max(120).optional(),
  model: z.string().max(200).optional(),
  session: SessionConfigSchema.optional(),
});

export interface TaskRecord {
  id: string;
  name: string;
  description: string | null;
  draft: TaskDefinition | null;
  latestVersion: number;
  deployedVersion: number | null;
  schedule: TaskSchedule | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskVersionRecord {
  taskId: string;
  version: number;
  definition: TaskDefinition;
  createdAt: string;
}

export interface StepLogEntry {
  /** Position of the step, e.g. `2` or `3.then.0`. */
  path: string;
  action: string;
  status: 'ok' | 'healed' | 'agent' | 'skipped' | 'failed';
  detail?: string;
  /** Locator that worked after a repair; a candidate to replace the one in the definition. */
  healed_target?: unknown;
  duration_ms: number;
}

export type ExecutionStatus = 'running' | 'completed' | 'failed';

export interface TaskExecutionRecord {
  id: string;
  taskId: string | null;
  taskName: string | null;
  version: number | null;
  status: ExecutionStatus;
  trigger: string;
  input: unknown;
  output: unknown;
  error: string | null;
  steps: StepLogEntry[];
  sessionId: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface SiteActionRecord {
  id: string;
  /** Host the action belongs to, e.g. `shop.example`. */
  host: string;
  name: string;
  description: string | null;
  input_schema: Record<string, unknown> | null;
  steps: TaskStep[];
  createdAt: string;
  updatedAt: string;
}

export function ensureTaskSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      draft TEXT,
      latest_version INTEGER NOT NULL DEFAULT 0,
      deployed_version INTEGER,
      schedule TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_versions (
      task_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      definition TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, version)
    );
    CREATE TABLE IF NOT EXISTS task_executions (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      task_name TEXT,
      version INTEGER,
      status TEXT NOT NULL,
      trigger TEXT NOT NULL,
      input TEXT,
      output TEXT,
      error TEXT,
      steps TEXT NOT NULL DEFAULT '[]',
      session_id TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );
    CREATE INDEX IF NOT EXISTS task_executions_task ON task_executions (task_id, started_at);
    CREATE TABLE IF NOT EXISTS site_actions (
      id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      input_schema TEXT,
      steps TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (host, name)
    );
  `);
}
