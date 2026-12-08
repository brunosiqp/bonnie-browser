import { z } from 'zod';
import type { Db } from '../automation/db.js';

export function ensureIdentitySchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS applications (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT,
      host TEXT NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS applications_host ON applications (host);

    CREATE TABLE IF NOT EXISTS auth_flows (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      is_recommended INTEGER NOT NULL DEFAULT 0,
      methods TEXT NOT NULL DEFAULT '[]',
      custom_fields TEXT NOT NULL DEFAULT '[]',
      login TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS auth_flows_application ON auth_flows (application_id);

    CREATE TABLE IF NOT EXISTS identities (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL,
      auth_flow_id TEXT,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      credential_types TEXT NOT NULL DEFAULT '[]',
      profile_name TEXT NOT NULL,
      error TEXT,
      last_authenticated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS identities_application ON identities (application_id);

    CREATE TABLE IF NOT EXISTS identity_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      identity_id TEXT NOT NULL,
      session_id TEXT,
      actor TEXT,
      action TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS identity_audit_identity ON identity_audit (identity_id, id);

    CREATE TABLE IF NOT EXISTS connect_tokens (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      callback_url TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      identity_id TEXT,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
}

export const CredentialSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('username_password'), username: z.string().min(1), password: z.string().min(1) }),
  /** `secret` is a base32 secret or an `otpauth://` URI; codes are generated locally. */
  z.object({ type: z.literal('authenticator'), secret: z.string().min(1), otp: z.string().optional() }),
  z.object({
    type: z.literal('custom'),
    fields: z.array(z.object({ name: z.string().min(1), value: z.string() })).max(50),
  }),
]);
export type Credential = z.infer<typeof CredentialSchema>;

export const CREDENTIAL_METHODS = ['username_password', 'authenticator', 'custom'] as const;

/** How the platform logs in. An extension of the auth flow resource. */
export const LoginConfigSchema = z.object({
  /** `steps`: deterministic steps. `manual`: a human logs in through the live view. */
  mode: z.enum(['steps', 'manual']).optional(),
  /** Absolute, or relative to the application URL. */
  login_url: z.string().min(1).max(2000).optional(),
  /** CSS selectors. Anything left out is detected by heuristics. */
  selectors: z
    .object({
      username: z.string().max(500).optional(),
      password: z.string().max(500).optional(),
      submit: z.string().max(500).optional(),
      otp: z.string().max(500).optional(),
      otp_submit: z.string().max(500).optional(),
    })
    .optional(),
  /** "Is it still logged in?" check: a page only reachable when logged in and, optionally, an element on it. */
  verify: z.object({ url: z.string().min(1).max(2000).optional(), selector: z.string().max(500).optional() }).optional(),
  second_factor: z.enum(['auto', 'none', 'totp', 'email', 'event']).optional(),
  /** Where codes sent by e-mail are read from: a registered provider or a URL to poll. */
  otp_inbox: z
    .object({
      provider: z.string().optional(),
      url: z.string().url().optional(),
      pattern: z.string().max(300).optional(),
    })
    .optional(),
  timeout_ms: z.number().int().min(1000).max(600_000).optional(),
  /** Ask a human to finish when the deterministic steps cannot. */
  manual_fallback: z.boolean().optional(),
});
export type LoginConfig = z.infer<typeof LoginConfigSchema>;

export interface ApplicationRecord {
  id: string;
  name: string;
  url: string | null;
  host: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthFlowRecord {
  id: string;
  applicationId: string;
  name: string;
  description: string | null;
  isRecommended: boolean;
  methods: string[];
  customFields: Array<{ name: string }>;
  login: LoginConfig;
  createdAt: string;
  updatedAt: string;
}

export type IdentityStatus = 'pending' | 'validated' | 'failed';

export interface IdentityRecord {
  id: string;
  applicationId: string;
  authFlowId: string | null;
  name: string;
  source: string;
  status: IdentityStatus;
  metadata: Record<string, unknown>;
  /** Kinds of credentials stored in the vault for this identity. Never the values. */
  credentialTypes: string[];
  profileName: string;
  error: string | null;
  lastAuthenticatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityAuditRecord {
  id: number;
  at: string;
  identityId: string;
  sessionId: string | null;
  actor: string | null;
  action: string;
  detail: unknown;
}
