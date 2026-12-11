/**
 * Where the profile of this run lives, as worked out at start: whether its directory was given
 * explicitly, and whether that directory lies inside the data directory an installed build
 * uses on its own.
 */
export const profileLocation = { explicit: false, insideDefault: false };

/**
 * True on a profile directory given explicitly that lies outside the data directory of the
 * person. Only such a run honours what exists for tests: the debugging switches and the
 * update feed taken from the environment.
 */
export function onTestProfile(): boolean {
  return profileLocation.explicit && !profileLocation.insideDefault;
}
