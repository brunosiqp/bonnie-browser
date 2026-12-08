import path from 'node:path';
import { FileKeyProvider, Vault } from '@bonnie/vault';

/**
 * Where the resource modules keep secrets (webhook signing secrets,
 * integration credentials, the request signing key). Backed by the vault
 * handed to `createPlatform({ vault })`; without one, by an encrypted vault
 * file inside the data directory whose key sits next to it.
 */
export class SecretStore {
  private readonly vault: Vault;
  private opening: Promise<void> | null = null;

  constructor(dataDir: string, vault?: Vault) {
    this.vault =
      vault ??
      new Vault(path.join(dataDir, 'resources.vault'), new FileKeyProvider(path.join(dataDir, 'resources.vault.key')));
  }

  open(): Promise<void> {
    this.opening ??= this.vault.open();
    return this.opening;
  }

  async get(id: string): Promise<string | null> {
    await this.open();
    return this.vault.get(id);
  }

  async put(id: string, value: string): Promise<void> {
    await this.open();
    await this.vault.put(id, value);
  }

  async delete(id: string): Promise<void> {
    await this.open();
    await this.vault.delete(id);
  }
}
