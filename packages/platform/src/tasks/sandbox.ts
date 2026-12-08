import { spawn } from 'node:child_process';

/**
 * Runs user supplied JavaScript in a restricted child process.
 *
 * Layers, from the inside out:
 * - the code runs in a separate V8 context that has no `require`, `process`,
 *   timers or network API, and where code generation from strings is off;
 * - no object of the host realm is ever handed to that context: requests and
 *   replies cross the boundary as JSON text only, and a refused dynamic import
 *   fails with an error of that context;
 * - the child locks its own `Error` stack trace hooks and drops `process.kill`,
 *   `process.binding`, `require` and the like before any user code runs;
 * - the child process runs under the Node permission model (no file system,
 *   no child processes, no workers, no native add-ons, no network), with a
 *   memory cap, an empty environment and a hard deadline enforced by the parent.
 *
 * The only way out is the list of operations the caller provides.
 */

export type SandboxOperation = (...args: unknown[]) => unknown | Promise<unknown>;

export interface SandboxOptions {
  /** Body of an async function. It receives `page`, `input`, `sleep`, `console` and `vars`. */
  code: string;
  input?: unknown;
  /** Exposed as `vars`: the variables of the task the code belongs to. */
  vars?: unknown;
  /** Operations exposed as `page.<name>(...)`. Arguments and results must be JSON values. */
  operations?: Record<string, SandboxOperation>;
  /** Wall clock limit for the whole run. Defaults to 30 seconds. */
  timeoutMs?: number;
  /** Limit for one uninterrupted stretch of user code. Defaults to 2 seconds. */
  sliceMs?: number;
  memoryMb?: number;
  /** Node executable. Defaults to the one running the platform. */
  nodePath?: string;
}

export interface SandboxResult {
  ok: boolean;
  result: unknown;
  error?: string;
  logs: string[];
}

const MAX_CODE_LENGTH = 200_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_CALLS = 10_000;

/** Evaluated inside the restricted context. Everything it creates belongs to that context. */
const PRELUDE = String.raw`
(() => {
  'use strict';
  // Call sites are never handed to the code.
  Object.defineProperty(Error, 'prepareStackTrace', { value: undefined, writable: false, configurable: false });
  const queue = [];
  const waiting = new Map();
  const logs = [];
  let seq = 0;
  const call = (op, args) => new Promise((resolve, reject) => {
    seq += 1;
    waiting.set(seq, { resolve, reject });
    queue.push({ type: 'call', id: seq, op, args });
  });
  const show = (value) => {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch (error) { return String(value); }
  };
  const log = (...args) => { if (logs.length < 200) logs.push(args.map(show).join(' ').slice(0, 2000)); };
  const finish = (ok, result, error) => {
    let safe = null;
    try { safe = result === undefined ? null : JSON.parse(JSON.stringify(result)); } catch (failure) { ok = false; error = 'The result is not JSON serialisable.'; }
    queue.push({ type: 'done', ok, result: ok ? safe : null, error, logs });
  };
  Object.defineProperty(globalThis, '__host', {
    writable: false,
    configurable: false,
    value: Object.freeze({
      drain() { const text = JSON.stringify(queue); queue.length = 0; return text; },
      settle(raw) {
        const message = JSON.parse(raw);
        const entry = waiting.get(message.id);
        if (!entry) return;
        waiting.delete(message.id);
        if (message.ok) entry.resolve(message.value); else entry.reject(new Error(message.error));
      },
      start(raw, main) {
        const message = JSON.parse(raw);
        const page = {};
        for (const op of message.ops) page[op] = (...args) => call(op, args);
        Object.freeze(page);
        const sleep = (ms) => call('sleep', [ms]);
        const console = Object.freeze({ log, info: log, warn: log, error: log });
        Promise.resolve()
          .then(() => main(page, message.input, sleep, console, message.vars))
          .then((result) => finish(true, result), (error) => finish(false, null, String(error && error.message || error)));
      },
    }),
  });
})();
`;

/** The program of the child process. Plain CommonJS, passed on the command line. */
const CHILD = String.raw`'use strict';
const vm = require('node:vm');
const readline = require('node:readline');
const exit = process.exit.bind(process);
const lock = (target, key, value) => {
  try { Object.defineProperty(target, key, { value, writable: false, configurable: false, enumerable: false }); } catch (error) {}
};
// Stack traces of this realm carry nothing and cannot be hooked.
lock(Error, 'prepareStackTrace', undefined);
lock(Error, 'stackTraceLimit', 0);
// Nothing below needs these; they are gone before any user code runs.
const denied = () => { throw new Error('Not available in the sandbox.'); };
for (const name of ['kill', 'abort', 'exit', 'binding', '_linkedBinding', 'dlopen', 'chdir', 'getBuiltinModule', 'loadEnvFile', 'execve', 'send', 'disconnect', '_debugProcess', '_debugEnd', 'setuid', 'setgid', 'seteuid', 'setegid', 'setgroups', 'initgroups']) {
  lock(process, name, denied);
}
lock(process, 'ppid', undefined);
lock(process, 'mainModule', undefined);
for (const name of ['require', 'module', 'exports', '__filename', '__dirname']) {
  try { delete globalThis[name]; } catch (error) {}
}
const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
  microtaskMode: 'afterEvaluate',
});
// Built in the restricted context, so a failed import hands out no object of this realm.
const importError = vm.runInContext('(() => { const Failure = Error; return () => new Failure("Dynamic import is not available in the sandbox."); })()', context);
const refuseImport = () => { throw importError(); };
let slice = 2000;
let finished = false;
const emit = (message) => {
  if (finished) return;
  const last = message.type === 'done';
  finished = last;
  process.stdout.write(JSON.stringify(message) + '\n', last ? () => exit(0) : undefined);
};
const fail = (error) => emit({ type: 'done', ok: false, result: null, error, logs: [] });
const run = (source) => vm.runInContext(source, context, { timeout: slice, filename: 'task-code.js', importModuleDynamically: refuseImport });
const pump = () => {
  const raw = run('__host.drain()');
  if (typeof raw !== 'string') return fail('The sandbox was tampered with.');
  for (const message of JSON.parse(raw)) emit(message);
};
const guarded = (work) => {
  try { work(); pump(); } catch (error) {
    fail(error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'The code ran for too long without yielding.' : String(error && error.message || error));
  }
};
// Promises settled by the host (a rejected dynamic import, for one) only continue on the next evaluation.
setInterval(() => { if (started && !finished) guarded(() => undefined); }, 25);
let started = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (finished) return;
  const message = JSON.parse(line);
  started = true;
  if (message.type === 'start') {
    slice = message.slice;
    guarded(() => {
      run(message.prelude);
      run('__host.start(' + JSON.stringify(JSON.stringify({ ops: message.ops, input: message.input, vars: message.vars })) + ', async (page, input, sleep, console, vars) => {\n' + message.code + '\n});');
    });
  } else if (message.type === 'reply') {
    guarded(() => run('__host.settle(' + JSON.stringify(JSON.stringify(message)) + ')'));
  }
});
`;

function toJson(value: unknown): unknown {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
}

export function runSandboxed(options: SandboxOptions): Promise<SandboxResult> {
  if (options.code.length > MAX_CODE_LENGTH) {
    return Promise.resolve({ ok: false, result: null, error: 'The code is too long.', logs: [] });
  }
  const timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? 30_000, 600_000));
  const operations = options.operations ?? {};
  const names = Object.keys(operations).filter((name) => /^[A-Za-z][A-Za-z0-9]*$/.test(name));

  return new Promise<SandboxResult>((resolve) => {
    const child = spawn(
      options.nodePath ?? process.execPath,
      [
        '--permission',
        '--disallow-code-generation-from-strings',
        // Lets the child answer dynamic imports itself; it always refuses them.
        '--experimental-vm-modules',
        `--max-old-space-size=${Math.max(32, Math.min(options.memoryMb ?? 128, 1024))}`,
        '-e',
        CHILD,
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // Nothing of the platform environment reaches the child.
        env: { ELECTRON_RUN_AS_NODE: '1', ...(process.env['SystemRoot'] ? { SystemRoot: process.env['SystemRoot'] } : {}) },
      },
    );
    let settled = false;
    let buffer = '';
    let received = 0;
    let calls = 0;
    let stderr = '';

    const finish = (result: SandboxResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(result);
    };
    const failure = (error: string): void => finish({ ok: false, result: null, error, logs: [] });
    const timer = setTimeout(() => failure(`The code did not finish within ${timeoutMs} ms.`), timeoutMs);
    const write = (message: unknown): void => {
      if (!settled && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    const handle = async (message: { type?: string; id?: number; op?: string; args?: unknown[] } & Partial<SandboxResult>): Promise<void> => {
      if (message.type === 'done') {
        return finish({
          ok: message.ok === true,
          result: message.ok === true ? (message.result ?? null) : null,
          ...(message.ok === true ? {} : { error: String(message.error ?? 'The code failed.') }),
          logs: Array.isArray(message.logs) ? message.logs.map(String) : [],
        });
      }
      if (message.type !== 'call' || typeof message.id !== 'number' || typeof message.op !== 'string') return;
      calls += 1;
      if (calls > MAX_CALLS) return failure('The code made too many calls.');
      const args = Array.isArray(message.args) ? message.args : [];
      try {
        let value: unknown;
        if (message.op === 'sleep') {
          const ms = Math.max(0, Math.min(Number(args[0]) || 0, 60_000));
          await new Promise((done) => setTimeout(done, ms));
        } else {
          const operation = names.includes(message.op) ? operations[message.op] : undefined;
          if (!operation) throw new Error(`Unknown operation "${message.op}".`);
          value = await operation(...args);
        }
        write({ type: 'reply', id: message.id, ok: true, value: toJson(value) });
      } catch (error) {
        write({ type: 'reply', id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      received += chunk.length;
      if (received > MAX_OUTPUT_BYTES) return failure('The code produced too much output.');
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          void handle(JSON.parse(line) as Parameters<typeof handle>[0]);
        } catch {
          failure('The sandbox sent an unreadable message.');
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => failure(`The sandbox could not start: ${error.message}`));
    child.on('exit', () => {
      // Give the last lines of output a chance to be handled first.
      setImmediate(() => {
        const reason = /SyntaxError[^\n]*/.exec(stderr)?.[0] ?? (/heap out of memory/i.test(stderr) ? 'The code ran out of memory.' : 'The sandbox stopped unexpectedly.');
        failure(reason);
      });
    });

    write({
      type: 'start',
      prelude: PRELUDE,
      code: options.code,
      input: toJson(options.input),
      vars: toJson(options.vars),
      ops: names,
      slice: Math.max(50, Math.min(options.sliceMs ?? 2000, 60_000)),
    });
  });
}
