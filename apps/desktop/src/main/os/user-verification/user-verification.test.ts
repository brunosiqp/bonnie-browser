import { describe, expect, test } from 'vitest';
import { osFor } from '../index';

describe.each(['win32', 'linux', 'darwin'] as const)('user verification on %s', (platform) => {
  const { userVerification } = osFor(platform);

  test('no check exists yet and none is claimed', async () => {
    expect(userVerification.available).toBe(false);
    expect(await userVerification.verify('Show a saved password')).toBe('unavailable');
  });
});
