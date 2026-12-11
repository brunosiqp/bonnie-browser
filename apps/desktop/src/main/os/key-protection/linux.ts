import type { KeyProtection } from './types';

const refuse = (): Promise<string> => Promise.reject(new Error('Key protection for the current account is not implemented on Linux'));

/**
 * Linux has no counterpart of the per-account wrapping used on Windows that works without a
 * running secret service, and talking to one is not done here yet. Nothing is wrapped: the
 * caller is told so and keeps only the copy protected by the application storage.
 */
export const keyProtection: KeyProtection = {
  available: false,
  protect: refuse,
  unprotect: refuse,
};
