import type { SessionConfig } from '../schema/session-config.js';
import { hasScope, requireScope, type ApiScope } from './auth.js';

interface KeyLike {
  id: string;
  scopes: readonly string[];
}

/** What `sessionConfigScopes` can ask for, in words, for the API description. */
export const SESSION_CONFIG_SCOPES: Array<{ scope: ApiScope; when: string }> = [
  { scope: 'identities:read', when: 'the session configuration carries `identities`' },
  { scope: 'profiles:read', when: 'the session configuration names a `browser.profile`' },
  { scope: 'profiles:write', when: 'the profile is used with `persist` (in addition to `profiles:read`)' },
  { scope: 'extensions:read', when: 'the session configuration lists `browser.extensions`' },
  { scope: 'volumes:read', when: 'the session configuration mounts a `browser.volume` read-only' },
  { scope: 'volumes:write', when: 'the session configuration mounts a `browser.volume` read-write (the default)' },
  { scope: 'integrations:read', when: 'the session configuration lists `integrations`' },
];

/**
 * Scopes a session configuration needs besides the one of the route that
 * received it: every stored resource the session would use is guarded by the
 * scope of that resource.
 */
export function sessionConfigScopes(config: SessionConfig | null | undefined): ApiScope[] {
  if (!config) return [];
  const scopes: ApiScope[] = [];
  // The session starts logged in as the identity.
  if (config.identities?.length) scopes.push('identities:read');
  const browser = config.browser ?? {};
  if (browser.profile?.name) {
    // The session starts with the cookies and storage of the profile; `persist` writes them back.
    scopes.push('profiles:read');
    if (browser.profile.persist) scopes.push('profiles:write');
  }
  if (browser.extensions?.length) scopes.push('extensions:read');
  if (browser.volume) {
    // A volume mounted read-write receives the downloads of the session.
    scopes.push(browser.volume.read_only ? 'volumes:read' : 'volumes:write');
  }
  if (config.integrations?.length) scopes.push('integrations:read');
  return scopes;
}

/** Refuses a session configuration that uses resources the key has no scope for. */
export function requireSessionConfigScopes(config: SessionConfig | null | undefined, key: KeyLike | null): void {
  for (const scope of sessionConfigScopes(config)) requireScope(key, scope);
}

/**
 * Holds a request about one session to the access that session needs: the key
 * created the session, or it holds `scope`. The answer is the same whether or
 * not the session exists, so nothing can be learnt about sessions by asking.
 */
export function requireSessionAccess(
  context: { store: { getSession(id: string): { apiKeyId: string | null } | undefined } },
  key: KeyLike | null,
  sessionId: string | null | undefined,
  scope: ApiScope,
): void {
  const creator = sessionId ? context.store.getSession(sessionId)?.apiKeyId : null;
  if (key && creator && creator === key.id) return;
  requireScope(key, scope);
}

/** Whether `requireSessionAccess` would let the key through. */
export function hasSessionAccess(
  context: { store: { getSession(id: string): { apiKeyId: string | null } | undefined } },
  key: KeyLike | null,
  sessionId: string | null | undefined,
  scope: ApiScope,
): boolean {
  if (!key) return false;
  const creator = sessionId ? context.store.getSession(sessionId)?.apiKeyId : null;
  return mayHoldSessionAccess(key, creator, scope);
}

/** What the routes that read the state of one session say about the access they need. */
export const SESSION_VIEW_CONDITION: Array<{ scope: ApiScope; when: string }> = [
  { scope: 'sessions:view', when: 'the session was created by another key' },
];

/**
 * Whether a key may be handed connection credentials of a session: it created
 * the session, or it holds the scope that covers that level of access.
 */
export function mayHoldSessionAccess(key: KeyLike | null, creatorKeyId: string | null | undefined, scope: ApiScope): boolean {
  if (!key) return false;
  if (creatorKeyId && creatorKeyId === key.id) return true;
  return hasScope(key.scopes, scope);
}
