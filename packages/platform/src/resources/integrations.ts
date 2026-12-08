import { z } from 'zod';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import { ApiError } from '../errors.js';
import { SuccessResponseSchema } from '../schema/responses.js';
import { newId } from '../util/ids.js';
import { type Db, parseJson, str, type Row } from './db.js';
import type { SecretStore } from './secret-store.js';

export interface IntegrationRecord {
  id: string;
  name: string;
  type: string;
  configuration: Record<string, unknown>;
  /** Names of the stored credentials; their values never leave the secret store. */
  credentialKeys: string[];
  createdAt: string;
}

const MAX_INTEGRATIONS = 100;
const secretId = (id: string): string => `integration:${id}:credentials`;

export function ensureIntegrationSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS integrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      configuration TEXT NOT NULL,
      credential_keys TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

/**
 * Registry of external services a project is connected to. Nothing is
 * contacted from here: an integration is a named record whose credentials are
 * kept in the secret store for the modules that use them.
 */
export class IntegrationService {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
  ) {
    ensureIntegrationSchema(db);
  }

  private toRecord(row: Row): IntegrationRecord {
    return {
      id: str(row.id),
      name: str(row.name),
      type: str(row.type),
      configuration: parseJson<Record<string, unknown>>(row.configuration, {}),
      credentialKeys: parseJson<string[]>(row.credential_keys, []),
      createdAt: str(row.created_at),
    };
  }

  list(): IntegrationRecord[] {
    return this.db.all('SELECT * FROM integrations ORDER BY created_at, id').map((row) => this.toRecord(row));
  }

  get(id: string): IntegrationRecord {
    const row = this.db.get('SELECT * FROM integrations WHERE id = ?', id);
    if (!row) throw ApiError.notFound('Integration not found.');
    return this.toRecord(row);
  }

  async create(input: {
    name: string;
    type: string;
    configuration?: Record<string, unknown>;
    credentials?: Record<string, string>;
  }): Promise<IntegrationRecord> {
    if (this.db.get('SELECT id FROM integrations WHERE name = ?', input.name)) {
      throw ApiError.conflict(`An integration named "${input.name}" already exists.`);
    }
    if (this.list().length >= MAX_INTEGRATIONS) throw ApiError.conflict(`Integration limit reached (${MAX_INTEGRATIONS}).`);
    const id = newId();
    const credentials = input.credentials ?? {};
    if (Object.keys(credentials).length > 0) await this.secrets.put(secretId(id), JSON.stringify(credentials));
    this.db.run(
      'INSERT INTO integrations (id, name, type, configuration, credential_keys, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.name,
      input.type,
      JSON.stringify(input.configuration ?? {}),
      JSON.stringify(Object.keys(credentials).sort()),
      new Date().toISOString(),
    );
    return this.get(id);
  }

  /** Credentials of an integration, for the module that acts on its behalf. */
  async credentials(id: string): Promise<Record<string, string>> {
    this.get(id);
    const stored = await this.secrets.get(secretId(id));
    if (!stored) return {};
    try {
      return JSON.parse(stored) as Record<string, string>;
    } catch {
      return {};
    }
  }

  async remove(id: string): Promise<void> {
    this.get(id);
    this.db.run('DELETE FROM integrations WHERE id = ?', id);
    await this.secrets.delete(secretId(id));
  }
}

const TAG = 'Integrations';

const CreateIntegrationSchema = z.object({
  name: z.string().min(1).max(120),
  type: z
    .string()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9][a-z0-9_-]*$/, 'may only contain lower-case letters, digits, dashes and underscores'),
  configuration: z.record(z.string(), z.unknown()).optional(),
  credentials: z.record(z.string().min(1).max(120), z.string().max(8192)).optional(),
});

const IntegrationSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  configuration: z.record(z.string(), z.unknown()),
  credential_keys: z.array(z.string()),
  created_at: z.string(),
});

function publicIntegration(record: IntegrationRecord): Record<string, unknown> {
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    configuration: record.configuration,
    credential_keys: record.credentialKeys,
    created_at: record.createdAt,
  };
}

export function integrationRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/integrations',
      summary: 'Register an integration; credentials are stored encrypted and never returned',
      tag: TAG,
      scope: 'integrations:write',
      body: CreateIntegrationSchema,
      response: { schema: z.object({ data: IntegrationSchema }) },
      handler: async ({ body, key, raw }, { resources, store }) => {
        const record = await resources.integrations.create(body);
        store.audit({ actor: key?.id, action: 'integration.create', target: record.id, remoteAddress: raw.ip });
        return { data: publicIntegration(record) };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/integrations',
      summary: 'List integrations',
      tag: TAG,
      scope: 'integrations:read',
      response: { schema: z.object({ data: z.object({ count: z.number().int(), items: z.array(IntegrationSchema) }) }) },
      handler: (_request, { resources }) => {
        const items = resources.integrations.list().map(publicIntegration);
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/integrations/:integrationId',
      summary: 'Delete an integration and its credentials',
      tag: TAG,
      scope: 'integrations:write',
      response: { schema: SuccessResponseSchema },
      handler: async ({ params, key, raw }, { resources, store }) => {
        const id = params['integrationId'] ?? '';
        await resources.integrations.remove(id);
        store.audit({ actor: key?.id, action: 'integration.delete', target: id, remoteAddress: raw.ip });
        return { data: { status: 'success' } };
      },
    }),
  ];
}
