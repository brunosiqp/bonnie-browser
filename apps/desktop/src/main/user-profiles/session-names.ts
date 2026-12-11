import { randomUUID } from 'node:crypto';
import { userProfileFiles } from './layout';

/**
 * Every name a browsing session is created under comes from this file, so no two kinds of
 * session can end up sharing storage by accident. A test fails when another file of the main
 * process builds such a name or asks Electron for a session itself.
 *
 *   user profile     storage on disk at `<folder of the user profile>/Session`
 *   private window   `private-<uuid>`, in memory
 *   guest            `guest-<uuid>`, in memory
 *   agent session    `agent-<session id>`, in memory
 *
 * A partition name without the `persist:` prefix never reaches the disk.
 */
const PRIVATE_PREFIX = 'private-';
const GUEST_PREFIX = 'guest-';
const AGENT_PREFIX = 'agent-';
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SessionKind = 'private' | 'guest' | 'agent';

/** The directory that holds the session storage of a user profile. */
export function userSessionPath(userProfileFolder: string): string {
  return userProfileFiles(userProfileFolder).sessionStorage;
}

export function privatePartition(uuid: string = randomUUID()): string {
  return named(PRIVATE_PREFIX, uuid);
}

export function guestPartition(uuid: string = randomUUID()): string {
  return named(GUEST_PREFIX, uuid);
}

export function agentPartition(sessionId: string): string {
  return named(AGENT_PREFIX, sessionId);
}

function named(prefix: string, id: string): string {
  // Nothing in an id may turn the name into another kind, least of all into a persistent one.
  if (!SAFE_ID.test(id)) throw new Error('Invalid session name');
  return `${prefix}${id}`;
}

/** The kind a partition name stands for, or null when this file did not build it. */
export function partitionKind(name: string): SessionKind | null {
  for (const [prefix, kind] of [
    [PRIVATE_PREFIX, 'private'],
    [GUEST_PREFIX, 'guest'],
    [AGENT_PREFIX, 'agent'],
  ] as const) {
    if (name.startsWith(prefix) && SAFE_ID.test(name.slice(prefix.length))) return kind;
  }
  return null;
}
