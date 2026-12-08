import type { SecretScope } from '@bonnie/vault';
import { repairStep, runAgent } from '../agent/agent.js';
import type { InterventionRegistry } from '../agent/interventions.js';
import type { LlmProvider } from '../agent/llm.js';
import { describeTarget, type PageDriver, StepError, type Target } from '../automation/page-driver.js';
import { delay } from '../util/ids.js';
import { evaluateExpression, ExpressionError, renderTemplate, renderText } from './expr.js';
import type { SiteActionRecord, StepLogEntry, TargetInput, TaskStep } from './model.js';
import { runSandboxed, type SandboxOperation } from './sandbox.js';

export interface StepRunnerOptions {
  driver: PageDriver;
  /** Secrets of the session. Everything written to the log or returned is masked with it. */
  scope: SecretScope;
  sessionId: string;
  variables: Record<string, unknown>;
  /** Resolves the language model lazily; `null` when none is configured. */
  provider: () => Promise<LlmProvider | null>;
  model?: string;
  /** Let the agent repair element steps that fail. */
  agentFallback: boolean;
  interventions: InterventionRegistry;
  siteAction?: (name: string, host: string) => SiteActionRecord | undefined;
  /** Logs the session in again when it dropped to a login page. */
  recover?: () => Promise<boolean>;
  cancelled?: () => boolean;
}

const MAX_EXECUTED_STEPS = 5000;
const MAX_ITERATIONS = 1000;
const MAX_NESTING = 8;

export class TaskFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskFailure';
  }
}

export function toTarget(input: TargetInput): Target {
  return typeof input === 'string' ? { selector: input } : input;
}

export function renderDeep(value: unknown, variables: Record<string, unknown>): unknown {
  if (typeof value === 'string') return renderTemplate(value, variables);
  if (Array.isArray(value)) return value.map((item) => renderDeep(item, variables));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderDeep(item, variables)]));
  }
  return value;
}

/** Page operations offered to sandboxed code. Results are masked before they leave the platform. */
export function sandboxPageOperations(driver: PageDriver, scope: SecretScope): Record<string, SandboxOperation> {
  const target = (value: unknown): Target => {
    if (typeof value === 'string') return { selector: value };
    if (value && typeof value === 'object' && !('ref' in value) && ('selector' in value || 'role' in value)) return value as Target;
    throw new Error('A target is a CSS selector or an object with a selector or a role.');
  };
  const masked = <T>(value: T): T => (value === undefined || value === null ? value : (JSON.parse(scope.mask(JSON.stringify(value))) as T));
  const str = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
  return {
    goto: async (url) => {
      const destination = new URL(str(url), await driver.url());
      if (destination.protocol !== 'http:' && destination.protocol !== 'https:') throw new Error('Only http and https URLs can be opened.');
      await driver.goto(destination.toString());
    },
    url: async () => masked(await driver.url()),
    click: (value) => driver.click(target(value)),
    fill: (value, text) => driver.fill(target(value), str(text)),
    select: (value, option) => driver.select(target(value), str(option)),
    press: (key) => driver.press(str(key)),
    exists: (value) => driver.exists(target(value)),
    text: async (value, attribute) => masked(await driver.textOf(target(value), typeof attribute === 'string' ? attribute : undefined)),
    extract: async (value, fields) =>
      masked(await driver.extractAll(target(value), fields && typeof fields === 'object' ? (fields as Record<string, { selector?: string; attribute?: string }>) : undefined)),
    waitFor: async (value, timeoutMs) => {
      await driver.locate(target(value), Math.max(0, Math.min(Number(timeoutMs) || 5000, 120_000)));
    },
    evaluate: async (expression) => masked(await driver.evaluate<unknown>(str(expression), { awaitPromise: true })),
  };
}

/**
 * Executes task steps deterministically over the page driver. When an element
 * step cannot find its element the language model is asked which element of
 * the current page the step meant; a step with a `goal` can, as a last resort,
 * be handed to the agent as a whole.
 */
export class StepRunner {
  readonly log: StepLogEntry[] = [];
  private executed = 0;

  constructor(private readonly options: StepRunnerOptions) {}

  private mask(value: string): string {
    return this.options.scope.mask(value);
  }

  private text(template: string): string {
    return renderText(template, this.options.variables);
  }

  async run(steps: TaskStep[], prefix = '', depth = 0): Promise<void> {
    if (depth > MAX_NESTING) throw new TaskFailure('The steps are nested too deeply.');
    for (const [index, step] of steps.entries()) {
      await this.options.interventions.waitWhilePaused(this.options.sessionId);
      if (this.options.cancelled?.()) throw new TaskFailure('The run was cancelled.');
      this.executed += 1;
      if (this.executed > MAX_EXECUTED_STEPS) throw new TaskFailure('The run executed too many steps.');
      const path = `${prefix}${index}`;
      const started = Date.now();
      const entry: StepLogEntry = { path, action: step.action, status: 'ok', duration_ms: 0 };
      this.log.push(entry);
      try {
        const result = await this.execute(step, path, depth, entry);
        if (step.as) this.options.variables[step.as] = result;
      } catch (error) {
        entry.status = 'failed';
        entry.detail = this.mask(error instanceof Error ? error.message : String(error));
        if (!step.optional) {
          entry.duration_ms = Date.now() - started;
          throw error instanceof TaskFailure ? error : new TaskFailure(`Step ${path} (${step.action}) failed: ${entry.detail}`);
        }
        entry.status = 'skipped';
      }
      entry.duration_ms = Date.now() - started;
    }
  }

  private evaluate(source: string): unknown {
    try {
      return evaluateExpression(source, this.options.variables);
    } catch (error) {
      if (error instanceof ExpressionError) throw new StepError('invalid', error.message);
      throw error;
    }
  }

  /** Runs an element step; on a miss tries a new login, then the model, then the agent. */
  private async onElement<T>(step: TaskStep, input: TargetInput, entry: StepLogEntry, act: (target: Target) => Promise<T>): Promise<T> {
    const target = toTarget(input);
    try {
      return await act(target);
    } catch (error) {
      if (!(error instanceof StepError) || (error.code !== 'not_found' && error.code !== 'timeout')) throw error;
      const { driver, scope } = this.options;
      if (this.options.recover && (await this.options.recover().catch(() => false))) {
        entry.detail = 'the session was logged in again';
        return act(target);
      }
      const provider = this.options.agentFallback ? await this.options.provider() : null;
      if (!provider) throw error;
      const goal = step.goal ?? `${step.action} ${describeTarget(target)}`;
      const repair = await repairStep({ driver, provider, scope, goal, model: this.options.model });
      if (repair) {
        const healed = await driver.stableTargetOf({ ref: repair.ref });
        const result = await act({ ref: repair.ref });
        entry.status = 'healed';
        entry.detail = `${describeTarget(target)} was not found; the step was repaired.`;
        if (healed) entry.healed_target = healed;
        return result;
      }
      if (!step.goal) throw error;
      const run = await runAgent({
        driver,
        provider,
        scope,
        sessionId: this.options.sessionId,
        prompt: step.goal,
        maxSteps: 8,
        model: this.options.model,
        interventions: this.options.interventions,
        cancelled: this.options.cancelled,
      });
      if (!run.success) throw new StepError('not_found', `${error.message} The agent could not complete the step either: ${run.error ?? 'no result'}`);
      entry.status = 'agent';
      entry.detail = `${describeTarget(target)} was not found; the agent completed the step in ${run.steps} steps.`;
      return run.result as T;
    }
  }

  private async execute(step: TaskStep, path: string, depth: number, entry: StepLogEntry): Promise<unknown> {
    const { driver, variables } = this.options;
    switch (step.action) {
      case 'navigate': {
        const url = new URL(this.text(step.url), await driver.url().catch(() => 'about:blank'));
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new StepError('invalid', 'Only http and https URLs can be opened.');
        await driver.goto(url.toString());
        return this.mask(await driver.url());
      }
      case 'click':
        await this.onElement(step, step.target, entry, (target) => driver.click(target));
        return null;
      case 'fill': {
        // Secret placeholders stay placeholders here; the driver resolves them while typing.
        const value = this.text(step.text);
        await this.onElement(step, step.target, entry, (target) => driver.fill(target, value));
        return null;
      }
      case 'select': {
        const value = this.text(step.value);
        await this.onElement(step, step.target, entry, (target) => driver.select(target, value));
        return null;
      }
      case 'press':
        await driver.press(step.key);
        return null;
      case 'wait':
        if (step.target) await driver.locate(toTarget(step.target), step.timeout_ms ?? 10_000);
        if (step.url) await driver.waitForUrl(this.text(step.url), step.timeout_ms ?? 10_000);
        if (step.ms !== undefined || (!step.target && !step.url)) await delay(step.ms ?? 500);
        return null;
      case 'extract': {
        const target = toTarget(step.target);
        if (step.all || step.fields) {
          const rows = await driver.extractAll(target, step.fields, step.attribute);
          return this.masked(step.all ? rows : (rows[0] ?? null));
        }
        const value = await this.onElement(step, step.target, entry, async (found) => {
          await driver.locate(found, 5000);
          return driver.textOf(found, step.attribute);
        });
        return typeof value === 'string' ? this.mask(value) : value;
      }
      case 'assert':
        if (!this.evaluate(step.expression)) throw new StepError('assertion', step.message ?? `Assertion failed: ${step.expression}`);
        return true;
      case 'set':
        return renderDeep(step.value, variables);
      case 'if': {
        const branch = this.evaluate(step.condition) ? step.then : (step.else ?? []);
        entry.detail = branch === step.then ? 'then' : 'else';
        await this.run(branch, `${path}.${entry.detail}.`, depth + 1);
        return null;
      }
      case 'for_each': {
        const items = this.evaluate(step.items);
        if (!Array.isArray(items)) throw new StepError('invalid', 'for_each needs an expression that yields a list.');
        if (items.length > MAX_ITERATIONS) throw new StepError('invalid', `for_each is limited to ${MAX_ITERATIONS} items.`);
        const key = step.item ?? 'item';
        for (const [index, item] of items.entries()) {
          variables[key] = item;
          variables['index'] = index;
          await this.run(step.steps, `${path}.${index}.`, depth + 1);
        }
        entry.detail = `${items.length} iterations`;
        return items.length;
      }
      case 'agent': {
        const provider = await this.options.provider();
        if (!provider) throw new StepError('invalid', 'The step needs a language model provider and none is configured.');
        const run = await runAgent({
          driver,
          provider,
          scope: this.options.scope,
          sessionId: this.options.sessionId,
          prompt: this.text(step.prompt),
          maxSteps: step.max_steps,
          outputSchema: step.output_schema,
          model: this.options.model,
          interventions: this.options.interventions,
          recover: this.options.recover,
          cancelled: this.options.cancelled,
        });
        entry.detail = `${run.steps} agent steps`;
        if (!run.success) throw new StepError('assertion', run.error ?? 'The agent did not complete the step.');
        entry.status = 'agent';
        return run.result;
      }
      case 'code': {
        const result = await runSandboxed({
          code: step.code,
          input: variables['input'],
          vars: variables,
          operations: sandboxPageOperations(driver, this.options.scope),
          timeoutMs: step.timeout_ms,
        });
        if (result.logs.length) entry.detail = this.mask(result.logs.join('\n').slice(0, 4000));
        if (!result.ok) throw new StepError('invalid', result.error ?? 'The code failed.');
        return this.masked(result.result);
      }
      case 'site_action': {
        let host = '';
        try {
          host = new URL(await driver.url()).host;
        } catch {
          host = '';
        }
        const action = this.options.siteAction?.(step.name, host);
        if (!action) throw new StepError('not_found', `No site action "${step.name}" is defined for ${host || 'this page'}.`);
        const outer = { ...variables };
        const params = renderDeep(step.params ?? {}, variables);
        for (const key of Object.keys(variables)) delete variables[key];
        Object.assign(variables, { input: params, params });
        try {
          await this.run(action.steps, `${path}.${action.name}.`, depth + 1);
          const { input: _input, params: _params, ...produced } = variables;
          return produced;
        } finally {
          for (const key of Object.keys(variables)) delete variables[key];
          Object.assign(variables, outer);
        }
      }
    }
  }

  private masked<T>(value: T): T {
    if (value === undefined || value === null) return value;
    return JSON.parse(this.mask(JSON.stringify(value))) as T;
  }
}
