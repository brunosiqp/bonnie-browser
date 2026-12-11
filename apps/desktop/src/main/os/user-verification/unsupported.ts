import type { UserVerification } from './types';

/** No check is made and none is claimed: the caller decides what to do without one. */
export const userVerification: UserVerification = {
  available: false,
  verify: async () => 'unavailable',
};
