/** Command line switches that open a debugging endpoint into the browser. */
export const DEBUGGING_SWITCHES = [
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-allow-origins',
  'remote-debugging-targets',
  'inspect',
  'inspect-brk',
  'inspect-port',
  'inspect-publish-uid',
] as const;

export interface ProfileLocation {
  /** True when a profile directory was given explicitly. */
  explicit: boolean;
  /**
   * True when that directory is the data directory an installed build uses by default, or lies
   * inside it. Secondary profiles of the person live there and are started with an explicit
   * directory too, so being explicit is not enough.
   */
  insideDefault: boolean;
}

/**
 * The switches are refused on an installed build unless the profile directory was given
 * explicitly and lies outside the default data directory, which is how tests drive the app.
 * Development builds keep them.
 */
export function debuggingSwitchesRefused(packaged: boolean, profile: ProfileLocation): boolean {
  return packaged && (!profile.explicit || profile.insideDefault);
}
