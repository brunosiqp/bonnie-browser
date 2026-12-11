import { BrowserStore } from '@bonnie/browser-core';
import { Vault } from '@bonnie/vault';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Suggestion } from '../shared/types';
import type { DataLayer } from './context';
import { OsKeyProvider } from './services/key-store';
import { looksLikeUrl, resolveInput, searchUrlFor } from './input';

/**
 * Per-profile persistent data: the SQLite store plus the encrypted vault.
 * The vault key is wrapped with the operating system credential store (DPAPI on Windows).
 */
export class ProfileData implements DataLayer {
  /** Tells whether the vault had to be recovered or reset while opening. */
  vaultRecovery: 'backup' | 'reset' | null = null;
  /** Tells whether the vault key sits on disk without operating system protection. */
  vaultUnprotected = false;

  private constructor(
    readonly store: BrowserStore,
    readonly vault: Vault,
    private readonly engine: () => string,
  ) {}

  static async open(dir: string, engine: () => string, log: (message: string) => void = () => {}): Promise<ProfileData> {
    mkdirSync(dir, { recursive: true });
    const keys = new OsKeyProvider(join(dir, 'vault.key'), join(dir, 'vault.json'), log);
    const vault = new Vault(join(dir, 'vault.json'), keys);
    await vault.open();
    const store = new BrowserStore(join(dir, 'browser.db'), { vault });
    const data = new ProfileData(store, vault, engine);
    data.vaultRecovery = keys.recovered;
    data.vaultUnprotected = keys.unprotected;
    return data;
  }

  isBookmarked(url: string): boolean {
    return this.store.bookmarks.isBookmarked(url);
  }

  toggleBookmark(url: string, title: string): void {
    if (this.store.bookmarks.isBookmarked(url)) this.store.bookmarks.removeByUrl(url);
    else this.store.bookmarks.add({ parentId: 'bar', title: title || url, url });
  }

  recordVisit(url: string, title: string): void {
    if (/^https?:/i.test(url)) this.store.history.addVisit({ url, title });
  }

  updateTitle(url: string, title: string): void {
    if (/^https?:/i.test(url) && title) this.store.history.setTitle(url, title);
  }

  suggest(text: string, tabs: { id: string; title: string; url: string }[]): Suggestion[] {
    const query = text.trim();
    if (!query) return [];
    const lower = query.toLowerCase();
    const out: Suggestion[] = [];
    const seen = new Set<string>();
    const push = (item: Suggestion): void => {
      const key = `${item.kind === 'tab' ? 'tab:' : ''}${item.url}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(item);
    };
    if (looksLikeUrl(query)) push({ kind: 'url', title: query, url: resolveInput(query, this.engine()) });
    push({ kind: 'search', title: query, url: searchUrlFor(query, this.engine()) });
    for (const tab of tabs) {
      if (`${tab.title} ${tab.url}`.toLowerCase().includes(lower) && /^https?:/.test(tab.url)) {
        push({ kind: 'tab', title: tab.title || tab.url, url: tab.url, tabId: tab.id });
      }
    }
    for (const node of this.store.bookmarks.search(query, 4)) {
      if (node.url) push({ kind: 'bookmark', title: node.title || node.url, url: node.url });
    }
    for (const entry of this.store.history.search(query, 6)) push({ kind: 'history', title: entry.title || entry.url, url: entry.url });
    return out.slice(0, 9);
  }

  close(): void {
    this.store.close();
  }
}
