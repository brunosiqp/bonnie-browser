import type { DefaultBrowser } from './types';

/** Nothing is registered, asked or assumed on a system without a layer. */
export const defaultBrowser: DefaultBrowser = {
  register: async () => 'unsupported',
  unregister: async () => undefined,
  isDefault: () => false,
  requestDefault: async () => 'unsupported',
};
