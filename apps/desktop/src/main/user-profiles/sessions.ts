import { session, type Session } from 'electron';
import { agentPartition, privatePartition, userSessionPath } from './session-names';

/**
 * The only place that asks Electron for a browsing session. Each kind gets its storage under
 * the name `session-names.ts` gives it.
 */

/** The persistent session of a user profile, stored inside the folder of that user profile. */
export function userSession(userProfileFolder: string): Session {
  return session.fromPath(userSessionPath(userProfileFolder));
}

/** A fresh in-memory session for a private window. */
export function privateSession(): Session {
  return session.fromPartition(privatePartition());
}

/** The in-memory session of one agent session. */
export function agentSession(sessionId: string): Session {
  return session.fromPartition(agentPartition(sessionId));
}
