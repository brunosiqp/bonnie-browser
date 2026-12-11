/** Where "open in a new window" may take a link or a tab, given the window it comes from. */

export type NewWindowStorage =
  /** No new window: the page belongs to an agent session, which has one window and its own storage. */
  | 'none'
  /** A private window on the same private session as the source. */
  | 'same-private-session'
  /** A regular window of the profile. */
  | 'profile';

/** A page never moves to storage less private than the one it was found in. */
export function newWindowStorage(source: { agent: boolean; isPrivate: boolean }): NewWindowStorage {
  if (source.agent) return 'none';
  return source.isPrivate ? 'same-private-session' : 'profile';
}
