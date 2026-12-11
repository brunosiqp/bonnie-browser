import { EventEmitter } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { osFor } from '../index';
import type { HelperProcess, StartHelper } from './types';

/** A helper that answers with `reply` and exits with `code` once its input is closed. */
function fakeHelper(reply: string, code: number | null = 0) {
  const calls: { program: string; args: string[]; input: string }[] = [];
  const startHelper: StartHelper = (program, args) => {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const call = { program, args, input: '' };
    calls.push(call);
    return Object.assign(child, {
      stdout,
      stdin: {
        end: (text: string) => {
          call.input = text;
          queueMicrotask(() => {
            if (reply) stdout.emit('data', Buffer.from(reply));
            child.emit('exit', code);
          });
        },
      },
      kill: vi.fn(),
    }) as unknown as HelperProcess;
  };
  return { calls, startHelper };
}

describe('key protection on Windows', () => {
  const { keyProtection } = osFor('win32');

  test('wraps through the system helper, with the value on its input and never among the arguments', async () => {
    const { calls, startHelper } = fakeHelper('V1JBUFBFRA==\r\n');
    expect(keyProtection.available).toBe(true);
    expect(await keyProtection.protect('S0VZ', startHelper)).toBe('V1JBUFBFRA==');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.program).toBe('powershell.exe');
    expect(calls[0]!.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(calls[0]!.args[3]).toContain('ProtectedData]::Protect(');
    expect(calls[0]!.args[3]).toContain('CurrentUser');
    expect(calls[0]!.args.join(' ')).not.toContain('S0VZ');
    expect(calls[0]!.input).toBe('S0VZ\n');
  });

  test('unwraps with the matching operation', async () => {
    const { calls, startHelper } = fakeHelper('S0VZ');
    expect(await keyProtection.unprotect('V1JBUFBFRA==', startHelper)).toBe('S0VZ');
    expect(calls[0]!.args[3]).toContain('ProtectedData]::Unprotect(');
    expect(calls[0]!.input).toBe('V1JBUFBFRA==\n');
  });

  test('a helper that fails, prints nothing or cannot start is an error', async () => {
    await expect(keyProtection.protect('S0VZ', fakeHelper('partial', 1).startHelper)).rejects.toThrow('exit code 1');
    await expect(keyProtection.protect('S0VZ', fakeHelper('').startHelper)).rejects.toThrow('exit code 0');
    await expect(
      keyProtection.protect('S0VZ', () => {
        throw new Error('ENOENT');
      }),
    ).rejects.toThrow('ENOENT');
  });

  test('a helper that never answers is stopped', async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn();
      const silent: StartHelper = () => ({ stdout: { on: () => undefined }, stdin: { end: () => undefined }, once: () => undefined, kill });
      const pending = keyProtection.protect('S0VZ', silent);
      const outcome = expect(pending).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(15_000);
      await outcome;
      expect(kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.each(['linux', 'darwin'] as const)('key protection on %s', (platform) => {
  const { keyProtection } = osFor(platform);

  test('says it is not available and starts nothing', async () => {
    const startHelper = vi.fn();
    expect(keyProtection.available).toBe(false);
    await expect(keyProtection.protect('S0VZ', startHelper)).rejects.toThrow();
    await expect(keyProtection.unprotect('V1JBUFBFRA==', startHelper)).rejects.toThrow();
    expect(startHelper).not.toHaveBeenCalled();
  });
});
