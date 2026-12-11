import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runMcpCli } from '@bonnie/mcp';
import {
  Bonnie,
  BonnieError,
  ConcurrencyLimitError,
  ConnectionError,
  RateLimitError,
  type SessionConfig,
  type TokenScope,
} from '@bonnie/sdk';

export const CLI_VERSION = '1.0.1';

export const USAGE = `Usage: bonnie <command> [options]

Commands:
  status                              Check that the platform answers
  sessions create                     Start a browser session
      --url <url>  --headless  --profile <name>  --persist  --tag <tag>...
      --recording | --no-recording  --max-duration <minutes>  --idle-timeout <minutes>  --open
  sessions list [--all] [--tag <tag>...] [--page <n>] [--limit <n>]
                                      List running sessions (--all: ended ones too)
  sessions get <id>                   Show one session
  sessions end <id>... | --all        End sessions
  sessions open <id> [--read-only] [--print]
                                      Open the live view of a session in the default browser
  profiles list                       List stored profiles
  profiles get <name>                 Show one profile
  profiles save <name> --session <id> [--description <text>]
                                      Save the state of a running session as a profile
  profiles delete <name>              Delete a profile
  tasks list [--page <n>] [--limit <n>]
  tasks get <id>
  tasks create <name> [--file <path>] [--description <text>]
  tasks run <id> [--input key=value...] [--session <id>] [--no-wait]
  tasks status <run-id>
  tasks delete <id>
  serve [--port <n>] [--host <address>] [--data-dir <path>] [--show-key]
                                      Run the platform without the desktop app
  mcp <browser|platform|docs|site-actions> [options]
                                      Start an MCP server on standard input and output

Global options:
  --json               Print machine-readable JSON
  --api-url <url>      Platform address (default: BONNIE_API_URL or http://127.0.0.1:4780)
  --api-key <key>      API key (default: BONNIE_API_KEY)
  -h, --help           Show this help
  -v, --version        Show the version
`;

/** The subset of a running platform that `bonnie serve` needs. */
export interface ServedPlatform {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly url: string;
  readonly apiKey: string;
}

export interface ServeOptions {
  dataDir: string;
  port?: number;
  host?: string;
  /** Host names accepted besides the loopback ones, for a platform reached through a name. */
  allowedHosts?: string[];
  allowedOrigins?: string[];
  chromium?: { extraArgs?: string[] };
  sessionDefaults?: { headless?: boolean };
}

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  /** Opens a URL in the default browser. */
  openUrl: (url: string) => Promise<void>;
  /** Builds the platform for `bonnie serve`. */
  createPlatform: (options: ServeOptions) => Promise<ServedPlatform>;
  /** Resolves when `bonnie serve` should stop. */
  untilShutdown: () => Promise<void>;
  /** Runs `bonnie mcp`; returns the exit code. */
  runMcp: (argv: readonly string[]) => Promise<number>;
}

class UsageError extends Error {}

function openInDefaultBrowser(url: string): Promise<void> {
  const [command, args] =
    process.platform === 'win32'
      ? (['rundll32', ['url.dll,FileProtocolHandler', url]] as const)
      : process.platform === 'darwin'
        ? (['open', [url]] as const)
        : (['xdg-open', [url]] as const);
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: 'ignore', detached: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function createLocalPlatform(options: ServeOptions): Promise<ServedPlatform> {
  let module: { createPlatform: (options: ServeOptions) => ServedPlatform };
  try {
    module = (await import('@bonnie/platform')) as unknown as typeof module;
  } catch (error) {
    throw new Error(
      `The platform package (@bonnie/platform) could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return module.createPlatform(options);
}

export function defaultIO(): CliIO {
  return {
    stdout: (text) => void process.stdout.write(`${text}\n`),
    stderr: (text) => void process.stderr.write(`${text}\n`),
    env: process.env,
    openUrl: openInDefaultBrowser,
    createPlatform: createLocalPlatform,
    untilShutdown: () =>
      new Promise((resolve) => {
        process.once('SIGINT', () => resolve());
        process.once('SIGTERM', () => resolve());
      }),
    runMcp: (argv) => runMcpCli(argv),
  };
}

const OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  'api-url': { type: 'string' },
  'api-key': { type: 'string' },
  url: { type: 'string' },
  headless: { type: 'boolean' },
  profile: { type: 'string' },
  persist: { type: 'boolean' },
  tag: { type: 'string', multiple: true },
  recording: { type: 'boolean' },
  'no-recording': { type: 'boolean' },
  'max-duration': { type: 'string' },
  'idle-timeout': { type: 'string' },
  open: { type: 'boolean' },
  all: { type: 'boolean' },
  page: { type: 'string' },
  limit: { type: 'string' },
  'read-only': { type: 'boolean' },
  print: { type: 'boolean' },
  session: { type: 'string' },
  description: { type: 'string' },
  file: { type: 'string' },
  input: { type: 'string', multiple: true },
  'no-wait': { type: 'boolean' },
  port: { type: 'string' },
  host: { type: 'string' },
  'data-dir': { type: 'string' },
  'show-key': { type: 'boolean' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

function number(flags: Flags, name: 'max-duration' | 'idle-timeout' | 'page' | 'limit' | 'port'): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value < 0) throw new UsageError(`--${name} must be a number, got "${raw}".`);
  return value;
}

function required(value: string | undefined, what: string): string {
  if (!value) throw new UsageError(`Missing ${what}.`);
  return value;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/** Parses `key=value` pairs; values that are valid JSON keep their type. */
export function parseInputs(pairs: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new UsageError(`--input expects key=value, got "${pair}".`);
    const raw = pair.slice(eq + 1);
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      /* plain text */
    }
    out[pair.slice(0, eq)] = value;
  }
  return out;
}

/** Aligned columns for terminal output. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)));
  const line = (cells: string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

function cell(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.join(',');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function describe(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null);
    const width = Math.max(0, ...entries.map(([key]) => key.length));
    return entries.map(([key, entry]) => `${`${key}:`.padEnd(width + 3)}${cell(entry)}`).join('\n');
  }
  return cell(value);
}

function isMissingRoute(error: BonnieError): boolean {
  return error.status === 501 || (error.status === 404 && /^Route [A-Z]+ \S+ not found\.?$/.test(error.message));
}

function explain(error: unknown, baseURL: string, feature: string): string {
  if (error instanceof UsageError) return error.message;
  if (error instanceof RateLimitError) return `The platform is rate limiting requests. Try again in ${error.retryAfter} seconds.`;
  if (error instanceof ConcurrencyLimitError) return `${error.message} End a running session first (bonnie sessions end <id>).`;
  if (error instanceof ConnectionError) {
    return `${error.message}\nIs the platform running? Start it with "bonnie serve", or set BONNIE_API_URL.`;
  }
  if (error instanceof BonnieError) {
    if (error.status === 401) return `${error.message}\nSet BONNIE_API_KEY or pass --api-key.`;
    if (isMissingRoute(error)) return `The platform at ${baseURL} does not provide ${feature} yet (HTTP ${error.status}).`;
    return error.status ? `${error.message} (HTTP ${error.status})` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

interface Context {
  bonnie: Bonnie;
  flags: Flags;
  args: string[];
  io: CliIO;
  /** Prints `value` as JSON with `--json`, otherwise the text built by `human`. */
  print: (value: unknown, human: () => string) => void;
}

type Command = (context: Context) => Promise<void>;

const sessions: Record<string, Command> = {
  async create({ bonnie, flags, io, print }) {
    if (flags.recording && flags['no-recording']) throw new UsageError('Pass --recording or --no-recording, not both.');
    const recording = flags.recording ? true : flags['no-recording'] ? false : undefined;
    const maxDuration = number(flags, 'max-duration');
    const idleTimeout = number(flags, 'idle-timeout');
    const config: SessionConfig = {
      session: compact({
        initial_url: flags.url,
        tags: flags.tag,
        recording: recording === undefined ? undefined : { active: recording },
        timeout:
          maxDuration === undefined && idleTimeout === undefined
            ? undefined
            : compact({ max_duration: maxDuration, idle_timeout: idleTimeout }),
      }),
      browser: compact({
        headless: flags.headless ? { active: true } : undefined,
        profile: flags.profile ? compact({ name: flags.profile, persist: flags.persist }) : undefined,
      }),
    };
    const created = await bonnie.sessions.create(config);
    print(created, () => describe({ id: created.id, cdp_url: created.cdp_url, live_view_url: created.live_view_url }));
    if (flags.open) await io.openUrl(created.live_view_url);
  },

  async list({ bonnie, flags, print }) {
    if (flags.all) {
      const requested = number(flags, 'limit');
      const allowed = [10, 20, 50] as const;
      const limit = allowed.find((value) => value === requested);
      if (requested !== undefined && limit === undefined) throw new UsageError('--limit must be 10, 20 or 50 with --all.');
      const page = await bonnie.sessions.list(compact({ page: number(flags, 'page'), limit, tags: flags.tag }));
      const items = (page as { items?: Array<Record<string, unknown>> }).items ?? [];
      print(page, () =>
        items.length
          ? table(
              ['ID', 'STATUS', 'CREATED', 'TAGS'],
              items.map((item) => [cell(item['session_id'] ?? item['id']), cell(item['status']), cell(item['created_at']), cell(item['tags'])]),
            )
          : 'No sessions.',
      );
      return;
    }
    const active = await bonnie.sessions.listActive(compact({ tags: flags.tag }));
    print(active, () =>
      active.items.length
        ? table(
            ['ID', 'STATUS', 'CREATED', 'TAGS'],
            active.items.map((item) => [item.session_id, item.status, item.created_at, cell(item.tags)]),
          )
        : 'No running sessions.',
    );
  },

  async get({ bonnie, args, print }) {
    const session = await bonnie.sessions.retrieve(required(args[0], 'session id'));
    print(session, () => describe(session));
  },

  async end({ bonnie, flags, args, print }) {
    if (flags.all) {
      if (args.length) throw new UsageError('Pass session ids or --all, not both.');
      const result = await bonnie.sessions.deleteAll();
      print(result, () => 'All sessions ended.');
      return;
    }
    if (args.length === 0) throw new UsageError('Missing session id (or --all).');
    const results: Array<{ id: string; status: string }> = [];
    for (const id of args) results.push({ id, status: (await bonnie.sessions.delete(id)).status });
    print(results, () => results.map((result) => `Session ${result.id} ended.`).join('\n'));
  },

  async open({ bonnie, flags, args, io, print }) {
    const id = required(args[0], 'session id');
    const scope: TokenScope = flags['read-only'] ? 'live_view_read_only' : 'live_view';
    const minted = await bonnie.sessions.tokens.create(id, { scopes: [scope] });
    const url =
      (flags['read-only'] ? minted.live_view_read_only_url : minted.live_view_url) ??
      minted.tokens.find((token) => token.scope === scope)?.url;
    if (!url || !/^https?:\/\//i.test(url)) throw new Error('The platform did not return a live view URL for this session.');
    if (!flags.print) await io.openUrl(url);
    print({ session_id: id, live_view_url: url, opened: !flags.print }, () => url);
  },
};

const profiles: Record<string, Command> = {
  async list({ bonnie, print }) {
    const list = await bonnie.profiles.list();
    print(list, () =>
      list.items.length
        ? table(
            ['NAME', 'STATUS', 'CREATED', 'DESCRIPTION'],
            list.items.map((item) => [item.name, item.status, item.created_at, item.description ?? '']),
          )
        : 'No profiles.',
    );
  },
  async get({ bonnie, args, print }) {
    const profile = await bonnie.profiles.retrieve(required(args[0], 'profile name'));
    print(profile, () => describe(profile));
  },
  async save({ bonnie, flags, args, print }) {
    const name = required(args[0], 'profile name');
    const result = await bonnie.profiles.create(
      compact({ name, session_id: required(flags.session, '--session <id>'), description: flags.description, source: 'session' as const }),
    );
    print(result, () => `Profile ${name} will be saved when session ${flags.session} ends.`);
  },
  async delete({ bonnie, args, print }) {
    const name = required(args[0], 'profile name');
    const result = await bonnie.profiles.delete(name);
    print(result, () => `Profile ${name} deleted.`);
  },
};

const tasks: Record<string, Command> = {
  async list({ bonnie, flags, print }) {
    const list = await bonnie.tasks.list(compact({ page: number(flags, 'page'), limit: number(flags, 'limit') }));
    print(list, () =>
      list.tasks?.length
        ? table(
            ['ID', 'NAME', 'UPDATED', 'DESCRIPTION'],
            list.tasks.map((task) => [task.id, task.name, cell(task.updatedAt), task.description ?? '']),
          )
        : 'No tasks.',
    );
  },
  async get({ bonnie, args, print }) {
    const task = await bonnie.tasks.retrieve(required(args[0], 'task id'));
    print(task, () => describe(task));
  },
  async create({ bonnie, flags, args, print }) {
    const name = required(args[0], 'task name');
    let code: string | undefined;
    if (flags.file) {
      try {
        code = await readFile(flags.file, 'utf8');
      } catch (error) {
        throw new UsageError(`Could not read ${flags.file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const task = await bonnie.tasks.create(compact({ name, code, description: flags.description }));
    print(task, () => `Task ${task.id} created.`);
  },
  async run({ bonnie, flags, args, print }) {
    const run = await bonnie.tasks.v2.run(
      required(args[0], 'task id'),
      compact({ input_params: parseInputs(flags.input ?? []), session_id: flags.session, sync: !flags['no-wait'] }),
      { timeout: 15 * 60_000 },
    );
    print(run, () => describe(run));
  },
  async status({ bonnie, args, print }) {
    const run = await bonnie.tasks.v2.runStatus(required(args[0], 'run id'));
    print(run, () => describe(run));
  },
  async delete({ bonnie, args, print }) {
    const id = required(args[0], 'task id');
    const result = await bonnie.tasks.delete(id);
    print(result, () => `Task ${id} deleted.`);
  },
};

const GROUPS: Record<string, { commands: Record<string, Command>; feature: string }> = {
  sessions: { commands: sessions, feature: 'sessions' },
  profiles: { commands: profiles, feature: 'profiles' },
  tasks: { commands: tasks, feature: 'stored tasks' },
};

async function serve(flags: Flags, io: CliIO, json: boolean): Promise<void> {
  const dataDir = path.resolve(flags['data-dir'] ?? io.env['BONNIE_DATA_DIR'] ?? path.join(os.homedir(), '.bonnie', 'platform'));
  // Settings a container or service file provides through the environment.
  const list = (name: string, separator: RegExp): string[] | undefined => {
    const items = (io.env[name] ?? '').split(separator).map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  };
  const envPort = io.env['BONNIE_PORT'];
  if (flags.port === undefined && envPort !== undefined && !/^\d{1,5}$/.test(envPort)) throw new UsageError(`BONNIE_PORT must be a number, got "${envPort}".`);
  const chromiumArgs = list('BONNIE_CHROMIUM_ARGS', /\s+/);
  const platform = await io.createPlatform(
    compact({
      dataDir,
      port: number(flags, 'port') ?? (envPort === undefined ? undefined : Number(envPort)),
      host: flags.host ?? (io.env['BONNIE_HOST'] || undefined),
      allowedHosts: list('BONNIE_ALLOWED_HOSTS', /,/),
      allowedOrigins: list('BONNIE_ALLOWED_ORIGINS', /,/),
      chromium: chromiumArgs ? { extraArgs: chromiumArgs } : undefined,
      sessionDefaults: /^(1|true)$/i.test(io.env['BONNIE_HEADLESS'] ?? '') ? { headless: true } : undefined,
    }),
  );
  await platform.start();
  const keyFile = path.join(dataDir, 'api-key');
  if (json) {
    io.stdout(JSON.stringify(compact({ url: platform.url, data_dir: dataDir, api_key_file: keyFile, api_key: flags['show-key'] ? platform.apiKey : undefined })));
  } else {
    io.stdout(`Bonnie platform listening on ${platform.url}`);
    io.stdout(`Data directory: ${dataDir}`);
    io.stdout(flags['show-key'] ? `API key: ${platform.apiKey}` : `API key file: ${keyFile} (pass --show-key to print the key)`);
    io.stdout('Press Ctrl+C to stop.');
  }
  try {
    await io.untilShutdown();
  } finally {
    await platform.stop();
  }
  if (!json) io.stdout('Stopped.');
}

/** Runs the command line and returns the process exit code. */
export async function run(argv: readonly string[], overrides: Partial<CliIO> = {}): Promise<number> {
  const io: CliIO = { ...defaultIO(), ...overrides };

  // `mcp` hands every following argument to the server launcher untouched.
  if (argv[0] === 'mcp') return io.runMcp(argv.slice(1));

  let flags: Flags;
  let positionals: string[];
  try {
    ({ values: flags, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true }));
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\nRun "bonnie --help" for usage.`);
    return 2;
  }
  const json = flags.json === true;

  if (flags.version) {
    io.stdout(CLI_VERSION);
    return 0;
  }
  const [group, action, ...args] = positionals;
  if (flags.help || !group) {
    (group || flags.help ? io.stdout : io.stderr)(USAGE);
    return flags.help ? 0 : 2;
  }

  const baseURL = flags['api-url'] ?? io.env['BONNIE_API_URL'] ?? io.env['BONNIE_BASE_URL'] ?? undefined;
  const bonnie = new Bonnie({ apiKey: flags['api-key'] ?? io.env['BONNIE_API_KEY'] ?? '', baseURL: baseURL || undefined });
  const fail = (error: unknown, feature: string): number => {
    const message = explain(error, bonnie.baseURL, feature);
    if (json) {
      const code = error instanceof BonnieError ? error.code : error instanceof UsageError ? 'usage' : 'error';
      io.stderr(JSON.stringify({ error: { code, message } }));
    } else {
      io.stderr(`Error: ${message}`);
    }
    return error instanceof UsageError ? 2 : 1;
  };

  try {
    if (group === 'serve') {
      await serve(flags, io, json);
      return 0;
    }
    if (group === 'status') {
      const health = await bonnie.health();
      const result = { url: bonnie.baseURL, ...health };
      io.stdout(json ? JSON.stringify(result, null, 2) : `Platform at ${bonnie.baseURL}: ${health.status} (version ${health.version})`);
      return 0;
    }
  } catch (error) {
    return fail(error, group);
  }

  const entry = GROUPS[group];
  if (!entry) {
    io.stderr(`Unknown command "${group}".\nRun "bonnie --help" for usage.`);
    return 2;
  }
  const command = action ? entry.commands[action] : undefined;
  if (!command) {
    const known = Object.keys(entry.commands).join(', ');
    io.stderr(action ? `Unknown command "${group} ${action}". Available: ${known}.` : `Missing subcommand for "${group}". Available: ${known}.`);
    return 2;
  }
  try {
    await command({
      bonnie,
      flags,
      args,
      io,
      print: (value, human) => io.stdout(json ? JSON.stringify(value ?? null, null, 2) : human()),
    });
    return 0;
  } catch (error) {
    return fail(error, entry.feature);
  }
}
