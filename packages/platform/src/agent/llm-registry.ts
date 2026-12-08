import type { Vault } from '@bonnie/vault';
import { flag, text, type Db, type SqlRow } from '../automation/db.js';
import { ApiError } from '../errors.js';
import { newId, nowIso } from '../util/ids.js';
import { ChatCompletionsProvider, MessagesProvider, type HttpProviderOptions, type LlmProvider } from './llm.js';

export const LLM_PROVIDER_KINDS = ['chat-completions', 'messages'] as const;
export type LlmProviderKind = (typeof LLM_PROVIDER_KINDS)[number];

export interface LlmProviderRecord {
  id: string;
  name: string;
  kind: LlmProviderKind;
  baseUrl: string;
  model: string;
  apiKeyHeader: string | null;
  /** Names of the extra headers; their values stay in the vault. */
  headerNames: string[];
  hasKey: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LlmProviderInput {
  name: string;
  kind: LlmProviderKind;
  base_url: string;
  model: string;
  api_key?: string;
  api_key_header?: string;
  headers?: Record<string, string>;
  is_default?: boolean;
}

const keyId = (id: string): string => `llm/${id}/api-key`;
const headersId = (id: string): string => `llm/${id}/headers`;

/**
 * Language model providers configured by the owner (their own keys) plus
 * providers registered in code. Keys and header values are kept in the vault
 * and are never returned.
 */
export class LlmRegistry {
  private readonly runtime = new Map<string, LlmProvider>();
  private defaultRuntime: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS llm_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        api_key_header TEXT,
        header_names TEXT NOT NULL DEFAULT '[]',
        has_key INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  /** Registers a provider object under a name. It takes precedence over stored providers. */
  register(name: string, provider: LlmProvider, options: { default?: boolean } = {}): void {
    this.runtime.set(name, provider);
    if (options.default || this.defaultRuntime === null) this.defaultRuntime = name;
  }

  unregister(name: string): void {
    this.runtime.delete(name);
    if (this.defaultRuntime === name) this.defaultRuntime = this.runtime.keys().next().value ?? null;
  }

  setDefault(name: string): void {
    if (!this.runtime.has(name)) throw new Error(`No provider is registered as "${name}".`);
    this.defaultRuntime = name;
  }

  runtimeNames(): string[] {
    return [...this.runtime.keys()];
  }

  private toRecord(row: SqlRow): LlmProviderRecord {
    return {
      id: text(row['id']),
      name: text(row['name']),
      kind: text(row['kind']) as LlmProviderKind,
      baseUrl: text(row['base_url']),
      model: text(row['model']),
      apiKeyHeader: row['api_key_header'] == null ? null : text(row['api_key_header']),
      headerNames: JSON.parse(text(row['header_names']) || '[]') as string[],
      hasKey: flag(row['has_key']),
      isDefault: flag(row['is_default']),
      createdAt: text(row['created_at']),
      updatedAt: text(row['updated_at']),
    };
  }

  list(): LlmProviderRecord[] {
    return this.db.all('SELECT * FROM llm_providers ORDER BY created_at, id').map((row) => this.toRecord(row));
  }

  get(idOrName: string): LlmProviderRecord | undefined {
    const row = this.db.get('SELECT * FROM llm_providers WHERE id = ? OR name = ?', idOrName, idOrName);
    return row ? this.toRecord(row) : undefined;
  }

  private checkUrl(value: string): string {
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
      return url.toString().replace(/\/+$/, '');
    } catch {
      throw ApiError.badRequest('base_url must be an http or https URL.');
    }
  }

  async create(input: LlmProviderInput): Promise<LlmProviderRecord> {
    if (this.get(input.name)) throw ApiError.conflict(`A provider named "${input.name}" already exists.`);
    const id = newId();
    const now = nowIso();
    const baseUrl = this.checkUrl(input.base_url);
    await this.vault.open();
    if (input.api_key) await this.vault.put(keyId(id), input.api_key, { kind: 'llm-api-key', providerId: id });
    if (input.headers && Object.keys(input.headers).length) {
      await this.vault.put(headersId(id), JSON.stringify(input.headers), { kind: 'llm-headers', providerId: id });
    }
    const first = this.list().length === 0;
    if (input.is_default) this.db.run('UPDATE llm_providers SET is_default = 0');
    this.db.run(
      `INSERT INTO llm_providers (id, name, kind, base_url, model, api_key_header, header_names, has_key, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.kind,
      baseUrl,
      input.model,
      input.api_key_header ?? null,
      JSON.stringify(Object.keys(input.headers ?? {})),
      input.api_key ? 1 : 0,
      input.is_default || first ? 1 : 0,
      now,
      now,
    );
    return this.get(id) as LlmProviderRecord;
  }

  async update(idOrName: string, patch: Partial<LlmProviderInput>): Promise<LlmProviderRecord> {
    const current = this.get(idOrName);
    if (!current) throw ApiError.notFound('Provider not found.');
    if (patch.name && patch.name !== current.name && this.get(patch.name)) {
      throw ApiError.conflict(`A provider named "${patch.name}" already exists.`);
    }
    await this.vault.open();
    if (patch.api_key !== undefined) {
      if (patch.api_key) await this.vault.put(keyId(current.id), patch.api_key, { kind: 'llm-api-key', providerId: current.id });
      else await this.vault.delete(keyId(current.id));
    }
    if (patch.headers !== undefined) {
      if (Object.keys(patch.headers).length) {
        await this.vault.put(headersId(current.id), JSON.stringify(patch.headers), { kind: 'llm-headers', providerId: current.id });
      } else await this.vault.delete(headersId(current.id));
    }
    if (patch.is_default) this.db.run('UPDATE llm_providers SET is_default = 0');
    this.db.run(
      `UPDATE llm_providers SET name = ?, kind = ?, base_url = ?, model = ?, api_key_header = ?, header_names = ?, has_key = ?, is_default = ?, updated_at = ? WHERE id = ?`,
      patch.name ?? current.name,
      patch.kind ?? current.kind,
      patch.base_url ? this.checkUrl(patch.base_url) : current.baseUrl,
      patch.model ?? current.model,
      patch.api_key_header ?? current.apiKeyHeader,
      JSON.stringify(patch.headers ? Object.keys(patch.headers) : current.headerNames),
      (patch.api_key !== undefined ? Boolean(patch.api_key) : current.hasKey) ? 1 : 0,
      (patch.is_default ?? current.isDefault) ? 1 : 0,
      nowIso(),
      current.id,
    );
    return this.get(current.id) as LlmProviderRecord;
  }

  async delete(idOrName: string): Promise<void> {
    const current = this.get(idOrName);
    if (!current) throw ApiError.notFound('Provider not found.');
    await this.vault.open();
    await this.vault.delete(keyId(current.id));
    await this.vault.delete(headersId(current.id));
    this.db.run('DELETE FROM llm_providers WHERE id = ?', current.id);
  }

  private async build(record: LlmProviderRecord): Promise<LlmProvider> {
    await this.vault.open();
    const apiKey = (await this.vault.get(keyId(record.id))) ?? undefined;
    const rawHeaders = await this.vault.get(headersId(record.id));
    const options: HttpProviderOptions = {
      baseUrl: record.baseUrl,
      model: record.model,
      apiKey,
      apiKeyHeader: record.apiKeyHeader ?? undefined,
      headers: rawHeaders ? (JSON.parse(rawHeaders) as Record<string, string>) : undefined,
    };
    return record.kind === 'messages' ? new MessagesProvider(options) : new ChatCompletionsProvider(options);
  }

  /** True when `resolve` would find a provider. */
  hasProvider(name?: string): boolean {
    if (name) return this.runtime.has(name) || this.get(name) !== undefined;
    return this.runtime.size > 0 || this.list().length > 0;
  }

  /** Picks a provider by name or id; without one, the default. */
  async resolve(name?: string): Promise<LlmProvider> {
    if (name) {
      const registered = this.runtime.get(name);
      if (registered) return registered;
      const record = this.get(name);
      if (!record) throw ApiError.badRequest(`No language model provider named "${name}" is configured.`);
      return this.build(record);
    }
    if (this.defaultRuntime) {
      const registered = this.runtime.get(this.defaultRuntime);
      if (registered) return registered;
    }
    const records = this.list();
    const record = records.find((item) => item.isDefault) ?? records[0];
    if (!record) {
      throw new ApiError(412, 'No language model provider is configured. Add one with POST /v1/llm-providers.');
    }
    return this.build(record);
  }
}
