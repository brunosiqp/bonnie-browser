import { describe, expect, it } from 'vitest';
import { runSandboxed } from './sandbox.js';

describe('code sandbox', () => {
  it('returns the result, the logs and the input', async () => {
    const result = await runSandboxed({
      code: 'console.log("hello", { n: input.n }); return { doubled: input.n * 2, vars };',
      input: { n: 21 },
      vars: { a: 1 },
    });
    expect(result).toEqual({ ok: true, result: { doubled: 42, vars: { a: 1 } }, logs: ['hello {"n":21}'] });
  });

  it('reaches the outside only through the operations it was given', async () => {
    const calls: unknown[][] = [];
    const result = await runSandboxed({
      code: `
        const title = await page.title('x');
        await sleep(5);
        let denied = '';
        try { await page.shutdown(); } catch (error) { denied = error.message; }
        return { title, denied, names: Object.keys(page) };
      `,
      operations: {
        title: (...args) => {
          calls.push(args);
          return 'Synthetic page';
        },
      },
    });
    expect(result.ok, result.error).toBe(true);
    expect(result.result).toEqual({ title: 'Synthetic page', denied: 'page.shutdown is not a function', names: ['title'] });
    expect(calls).toEqual([['x']]);
  });

  it('reports an operation failure to the code as an exception', async () => {
    const result = await runSandboxed({
      code: 'try { await page.fail(); } catch (error) { return error.message; }',
      operations: {
        fail: () => {
          throw new Error('nope');
        },
      },
    });
    expect(result.result).toBe('nope');
  });

  it('has no access to the process, modules, timers, the network or code generation', async () => {
    const result = await runSandboxed({
      code: `
        const probe = (source) => { try { return typeof source(); } catch (error) { return 'error'; } };
        let generated = 'blocked';
        try { generated = (async () => {}).constructor('return 1'); } catch (error) { generated = 'blocked'; }
        let evaluated = 'blocked';
        try { evaluated = (0, eval)('1 + 1'); } catch (error) { evaluated = 'blocked'; }
        let imported = 'blocked';
        let escaped = 'blocked';
        try { await import('node:fs'); imported = 'loaded'; } catch (error) {
          imported = 'blocked';
          try { escaped = typeof error.constructor.constructor('return process')(); } catch (inner) { escaped = 'blocked'; }
        }
        return {
          process: probe(() => process),
          require: probe(() => require),
          fetch: probe(() => fetch),
          setTimeout: probe(() => setTimeout),
          globalProcess: typeof globalThis.process,
          generated,
          evaluated,
          imported,
          escaped,
        };
      `,
    });
    expect(result.ok, result.error).toBe(true);
    expect(result.result).toEqual({
      process: 'error',
      require: 'error',
      fetch: 'error',
      setTimeout: 'error',
      globalProcess: 'undefined',
      generated: 'blocked',
      evaluated: 'blocked',
      imported: 'blocked',
      escaped: 'blocked',
    });
  });

  it('gives no handle on the host realm through sloppy this, stack trace hooks or a failed import', async () => {
    const result = await runSandboxed({
      code: `
        const out = {};
        const sloppy = (function () { return this; })();
        out.sloppyThis = sloppy === globalThis ? typeof sloppy.process + '/' + typeof sloppy.require : 'foreign';

        // Call sites would expose the functions and receivers of the frames below the code.
        Error.prepareStackTrace = (error, sites) => sites;
        out.stack = typeof new Error('x').stack;
        out.hook = typeof Error.prepareStackTrace;

        let failure = null;
        try { await import('node:fs'); } catch (error) { failure = error; }
        out.importMessage = failure && failure.message;
        out.importErrorIsLocal = failure instanceof Error && Object.getPrototypeOf(failure) === Error.prototype;

        const reach = (source) => {
          try { return typeof failure.constructor.constructor(source)(); } catch (error) { return 'blocked'; }
        };
        out.process = reach('return process');
        out.require = reach('return require');

        const Foreign = failure.constructor;
        Foreign.prepareStackTrace = (error, sites) => sites;
        out.foreignStack = typeof new Foreign('x').stack;
        return out;
      `,
    });
    expect(result.ok, result.error).toBe(true);
    expect(result.result).toEqual({
      sloppyThis: 'undefined/undefined',
      stack: 'string',
      hook: 'undefined',
      importMessage: 'Dynamic import is not available in the sandbox.',
      importErrorIsLocal: true,
      process: 'blocked',
      require: 'blocked',
      foreignStack: 'string',
    });
  });

  it('stops code that never yields', async () => {
    const started = Date.now();
    const result = await runSandboxed({ code: 'for (;;) {}', sliceMs: 200, timeoutMs: 10_000 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/too long/);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it('enforces the overall deadline on code that waits forever', async () => {
    const result = await runSandboxed({ code: 'await new Promise(() => {});', timeoutMs: 400 });
    expect(result).toMatchObject({ ok: false, error: 'The code did not finish within 400 ms.' });
  });

  it('reports syntax errors and thrown errors', async () => {
    const syntax = await runSandboxed({ code: 'return (;' });
    expect(syntax.ok).toBe(false);
    expect(syntax.error).toBeTruthy();
    const thrown = await runSandboxed({ code: 'throw new Error("boom");' });
    expect(thrown).toMatchObject({ ok: false, error: 'boom' });
  });

  it('cannot tamper with the bridge', async () => {
    const result = await runSandboxed({
      code: `
        'use strict';
        let outcome = 'frozen';
        try { __host.drain = () => ({}); outcome = 'replaced'; } catch (error) { outcome = 'frozen'; }
        return outcome;
      `,
    });
    expect(result.result).toBe('frozen');
  });
});
