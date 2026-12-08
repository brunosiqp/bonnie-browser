import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseJson, text, textOrNull, type Db, type EventSink, type SqlRow } from '../automation/db.js';
import { PageDriver } from '../automation/page-driver.js';
import type { ManagedSession, SessionEngine } from '../engine/engine.js';
import { ApiError } from '../errors.js';
import type { IdentityService } from '../identities/service.js';
import { newId, nowIso } from '../util/ids.js';
import { runAgent, type AgentStepRecord } from './agent.js';
import { runComputerUse, type ComputerUseAdapter } from './computer-use.js';
import type { InterventionRegistry } from './interventions.js';
import type { JsonSchema } from './json-schema.js';
import type { LlmRegistry } from './llm-registry.js';
import { isZip, readZip, safeEntryName, ZipError } from './zip.js';

export interface WebTaskInput {
  prompt: string;
  url?: string;
  /** `snapshot` (default) or the name of a registered computer-use adapter. */
  agent?: string;
  /** Name or id of a configured language model provider. */
  provider?: string;
  model?: string;
  max_steps?: number;
  /** Seconds. */
  llm_timeout?: number;
  human_intervention?: boolean;
  secret_values?: Record<string, string>;
  /** Hosts where `secret_values` may be typed. Defaults to the host of `url`, or of the current page. */
  secret_domains?: string[];
  output_schema?: JsonSchema;
  screenshots?: boolean;
  tags?: string[];
}

export interface WebTaskOutcome {
  workflowId: string;
  sessionId: string;
  status: 'COMPLETED' | 'FAILED';
  result: unknown;
  error?: string;
  steps: number;
  tags: string[];
}

export interface AgentRunRecord {
  id: string;
  sessionId: string | null;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  prompt: string;
  result: unknown;
  error: string | null;
  transcript: AgentStepRecord[];
  tags: string[];
  steps: number;
  createdAt: string;
  endedAt: string | null;
}

export interface AgentServiceOptions {
  db: Db;
  engine: SessionEngine;
  llm: LlmRegistry;
  identities: IdentityService;
  interventions: InterventionRegistry;
  events: EventSink;
  computerUseAdapters?: Record<string, ComputerUseAdapter>;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.html': 'text/html',
  '.md': 'text/markdown',
  '.zip': 'application/zip',
  '.xml': 'application/xml',
};

/** The web agent: runs, their transcripts, pause/resume, files and the human in the loop. */
export class AgentService {
  private readonly db: Db;
  private readonly engine: SessionEngine;
  private readonly llm: LlmRegistry;
  private readonly identities: IdentityService;
  readonly interventions: InterventionRegistry;
  private readonly adapters: Map<string, ComputerUseAdapter>;
  private readonly active = new Map<string, Promise<WebTaskOutcome>>();

  constructor(options: AgentServiceOptions) {
    this.db = options.db;
    this.engine = options.engine;
    this.llm = options.llm;
    this.identities = options.identities;
    this.interventions = options.interventions;
    this.adapters = new Map(Object.entries(options.computerUseAdapters ?? {}));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        status TEXT NOT NULL,
        prompt TEXT NOT NULL,
        result TEXT,
        error TEXT,
        transcript TEXT NOT NULL DEFAULT '[]',
        tags TEXT NOT NULL DEFAULT '[]',
        steps INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        ended_at TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_runs_session ON agent_runs (session_id);
    `);
    // Runs interrupted by a restart can never finish.
    this.db.run("UPDATE agent_runs SET status = 'FAILED', error = 'The platform restarted.', ended_at = ? WHERE status = 'RUNNING'", nowIso());
    this.engine.addHooks({ onTerminated: (session) => this.interventions.clear(session.id) });
  }

  registerComputerUseAdapter(name: string, adapter: ComputerUseAdapter): void {
    this.adapters.set(name, adapter);
  }

  // -------------------------------------------------------------------- runs

  private toRun(row: SqlRow): AgentRunRecord {
    return {
      id: text(row['id']),
      sessionId: textOrNull(row['session_id']),
      status: text(row['status']) as AgentRunRecord['status'],
      prompt: text(row['prompt']),
      result: parseJson<unknown>(row['result'], null),
      error: textOrNull(row['error']),
      transcript: parseJson<AgentStepRecord[]>(row['transcript'], []),
      tags: parseJson<string[]>(row['tags'], []),
      steps: Number(row['steps'] ?? 0),
      createdAt: text(row['created_at']),
      endedAt: textOrNull(row['ended_at']),
    };
  }

  getRun(workflowId: string): AgentRunRecord | undefined {
    const row = this.db.get('SELECT * FROM agent_runs WHERE id = ?', workflowId);
    return row ? this.toRun(row) : undefined;
  }

  /**
   * Starts a web task. `workflowId` is known right away; `done` settles with
   * the outcome and never rejects for failures of the task itself.
   */
  async start(input: WebTaskInput, options: { sessionId?: string; apiKeyId?: string | null } = {}): Promise<{ workflowId: string; sessionId: string; done: Promise<WebTaskOutcome> }> {
    if (input.agent && input.agent !== 'snapshot' && !this.adapters.has(input.agent)) {
      throw ApiError.badRequest(`Unknown agent "${input.agent}". Available: snapshot${[...this.adapters.keys()].map((name) => `, ${name}`).join('')}.`);
    }
    if (input.url) {
      let url: URL;
      try {
        url = new URL(input.url);
      } catch {
        throw ApiError.badRequest('Invalid URL.');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw ApiError.badRequest('Only http and https URLs can be opened.');
    }
    // Fail before a browser is started when no model can be reached.
    const provider = !input.agent || input.agent === 'snapshot' ? await this.llm.resolve(input.provider) : null;
    const tags = [...new Set(input.tags ?? [])];

    let session: ManagedSession;
    let owned = false;
    if (options.sessionId) {
      session = this.engine.requireReady(options.sessionId);
    } else {
      session = await this.engine.create({ session: { tags } }, { apiKeyId: options.apiKeyId ?? null });
      owned = true;
    }
    const controller = session.controller;
    if (!controller) throw new ApiError(500, 'The session did not start.');
    const scope = this.identities.scopeFor(session.id);
    const driver = new PageDriver(controller, { scope });

    try {
      const secrets = Object.entries(input.secret_values ?? {});
      if (secrets.length) {
        let domains = input.secret_domains;
        if (!domains?.length) {
          const base = input.url ?? (await driver.url());
          const host = /^https?:/i.test(base) ? new URL(base).hostname : '';
          if (!host) throw ApiError.badRequest('secret_values need a url, secret_domains or a session that is already on the target site.');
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
      if (owned) await this.engine.terminate(session.id, 'agent_failed');
      throw error;
    }

    const workflowId = newId();
    this.db.run(
      "INSERT INTO agent_runs (id, session_id, status, prompt, tags, created_at) VALUES (?, ?, 'RUNNING', ?, ?, ?)",
      workflowId,
      session.id,
      scope.mask(input.prompt),
      JSON.stringify(tags),
      nowIso(),
    );

    const done = (async (): Promise<WebTaskOutcome> => {
      let outcome: WebTaskOutcome;
      let transcript: unknown[] = [];
      try {
        if (input.url) await driver.goto(input.url);
        this.engine.touch(session.id);
        if (provider) {
          const run = await runAgent({
            driver,
            provider,
            scope,
            sessionId: session.id,
            prompt: input.prompt,
            maxSteps: input.max_steps,
            outputSchema: input.output_schema,
            model: input.model,
            llmTimeoutMs: input.llm_timeout ? input.llm_timeout * 1000 : undefined,
            humanIntervention: input.human_intervention ?? false,
            interventions: this.interventions,
            screenshots: input.screenshots,
            files: await this.fileMap(session),
            tags,
            recover: () => this.identities.recoverSession(session.id),
            cancelled: () => this.engine.get(session.id)?.phase !== 'ready',
          });
          transcript = run.transcript;
          outcome = {
            workflowId,
            sessionId: session.id,
            status: run.success ? 'COMPLETED' : 'FAILED',
            result: run.result,
            error: run.success ? undefined : (run.error ?? 'The agent did not complete the task.'),
            steps: run.steps,
            tags,
          };
        } else {
          const run = await runComputerUse({
            controller,
            adapter: this.adapters.get(input.agent as string) as ComputerUseAdapter,
            scope,
            goal: input.prompt,
            maxSteps: input.max_steps,
            waitWhilePaused: () => this.interventions.waitWhilePaused(session.id),
          });
          transcript = run.actions;
          outcome = {
            workflowId,
            sessionId: session.id,
            status: run.success ? 'COMPLETED' : 'FAILED',
            result: run.result,
            error: run.success ? undefined : scope.mask(run.message ?? 'The agent did not complete the task.'),
            steps: run.steps,
            tags,
          };
        }
      } catch (error) {
        outcome = {
          workflowId,
          sessionId: session.id,
          status: 'FAILED',
          result: null,
          error: scope.mask(error instanceof Error ? error.message : String(error)),
          steps: transcript.length,
          tags,
        };
      }
      this.db.run(
        'UPDATE agent_runs SET status = ?, result = ?, error = ?, transcript = ?, steps = ?, ended_at = ? WHERE id = ?',
        outcome.status,
        JSON.stringify(outcome.result ?? null),
        outcome.error ?? null,
        JSON.stringify(transcript),
        outcome.steps,
        nowIso(),
        workflowId,
      );
      if (owned) await this.engine.terminate(session.id, 'agent_finished');
      this.active.delete(workflowId);
      return outcome;
    })();
    this.active.set(workflowId, done);
    return { workflowId, sessionId: session.id, done };
  }

  /** Runs a web task to completion. */
  async perform(input: WebTaskInput, options: { sessionId?: string; apiKeyId?: string | null } = {}): Promise<WebTaskOutcome> {
    return (await this.start(input, options)).done;
  }

  // ------------------------------------------------------------ pause / help

  pause(sessionId: string): void {
    this.engine.requireReady(sessionId);
    this.interventions.pause(sessionId);
  }

  resume(sessionId: string): void {
    this.engine.requireReady(sessionId);
    this.interventions.resume(sessionId);
  }

  // ------------------------------------------------------------------- files

  private filesDir(session: ManagedSession): string {
    return path.join(session.workDir, 'agent-files');
  }

  private async fileMap(session: ManagedSession): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const file of await this.listFiles(session.id)) map.set(file.name, path.join(this.filesDir(session), file.name));
    return map;
  }

  /** Stores an upload for the agent of a session. ZIP archives are unpacked unless `extract` is false. */
  async saveFile(sessionId: string, upload: { filename: string; data: Buffer }, extract = true): Promise<string[]> {
    const session = this.engine.requireReady(sessionId);
    const dir = this.filesDir(session);
    const entries: Array<{ name: string; data: Buffer }> = [];
    if (extract && isZip(upload.data)) {
      try {
        entries.push(...readZip(upload.data));
      } catch (error) {
        throw ApiError.badRequest(error instanceof ZipError ? error.message : 'The archive could not be read.');
      }
    } else {
      const name = safeEntryName(path.basename(upload.filename.replace(/\\/g, '/')) || 'upload.bin');
      if (!name) throw ApiError.badRequest('Invalid file name.');
      entries.push({ name, data: upload.data });
    }
    const written: string[] = [];
    for (const entry of entries) {
      const target = path.resolve(dir, entry.name);
      if (target !== dir && !target.startsWith(dir + path.sep)) throw ApiError.badRequest('Invalid file name.');
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, entry.data);
      written.push(entry.name);
    }
    return written;
  }

  async listFiles(sessionId: string): Promise<Array<{ name: string; size: number; type: string; lastModified: string }>> {
    const session = this.engine.requireReady(sessionId);
    const root = this.filesDir(session);
    const out: Array<{ name: string; size: number; type: string; lastModified: string }> = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), name);
        else if (entry.isFile()) {
          const info = await stat(path.join(dir, entry.name));
          out.push({
            name,
            size: info.size,
            type: MIME_BY_EXTENSION[path.extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
            lastModified: info.mtime.toISOString(),
          });
        }
      }
    };
    await walk(root, '');
    return out.sort((left, right) => left.name.localeCompare(right.name));
  }
}
