import type { SystemProgram } from '../paths/types';

/** The part of a started helper the key protection talks to. */
export interface HelperProcess {
  readonly stdin: { end(text: string): unknown };
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown };
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  kill(): unknown;
}

/** Starts a system helper with piped input and output. */
export type StartHelper = (program: SystemProgram, args: string[]) => HelperProcess;

/**
 * Wrapping of a key for the current account of the operating system, independent of the
 * storage the application framework offers. Values are base64 text in both directions.
 */
export interface KeyProtection {
  /** False where the system offers no such wrapping; `protect` and `unprotect` then reject. */
  readonly available: boolean;
  protect(base64: string, startHelper: StartHelper): Promise<string>;
  unprotect(wrapped: string, startHelper: StartHelper): Promise<string>;
}
