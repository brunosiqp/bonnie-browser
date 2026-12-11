import type { KeyProtection } from './types';

const refuse = (): Promise<string> => Promise.reject(new Error('This system has no key protection for the current account'));

export const keyProtection: KeyProtection = {
  available: false,
  protect: refuse,
  unprotect: refuse,
};
