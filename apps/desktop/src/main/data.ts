import { BrowserStore } from '@bonnie/browser-core';
import { Vault } from '@bonnie/vault';
import { mkdirSync } from 'node:fs';
import type { Suggestion } from '../shared/types';
import { OsKeyProvider } from './services/key-store';
import { looksLikeUrl, resolveInput, searchUrlFor } from './input';
import { userProfileFiles } from './user-profiles/layout';

/** Data operations the window controller needs. Backed by the database of a user profile. */
export interface DataLayer {
  isBookmarked(url: string): boolean;
  toggleBookmark(url: string, title: string): void;
  recordVisit(url: string, title: string): void;
  updateTitle(url: string, title: string): void;
  suggest(text: string, tabs: { id: string; title: string; url: string }[]): Suggestion[];
}

/** What the address field offers from the text alone and the open tabs, before any stored data. */
function typedSuggestions(query: string, tabs: { id: string; title: string; url: string }[], engine: string, push: (item: Suggestion) => void): void {
  const lower = query.toLowerCase();
  if (looksLikeUrl(query)) push({ kind: 'url', title: query, url: resolveInput(query, engine) });
  push({ kind: 'search', title: query, url: searchUrlFor(query, engine) });
  for (const tab of tabs) {
    if (`${tab.title} ${tab.url}`.toLowerCase().includes(lower) && /^https?:/.test(tab.url)) {
      push({ kind: 'tab', title: tab.title || tab.url, url: tab.url, tabId: tab.id });
    }
  }
}

function collector(): { out: Suggestion[]; push: (item: Suggestion) => void } {
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  return {
    out,
    push: (item) => {
      const key = `${item.kind === 'tab' ? 'tab:' : ''}${item.url}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(item);
    },
  };
}

/**
 * The persistent data of one user profile: the SQLite store plus the encrypted vault, both
 * inside the folder of that user profile. The vault key is wrapped with the operating system
 * credential store (DPAPI on Windows).
 */
export class UserProfileData implements DataLayer {
  /** Tells whether the vault had to be recovered or reset while opening. */
  vaultRecovery: 'backup' | 'reset' | null = null;
  /** Tells whether the vault key sits on disk without operating system protection. */
  vaultUnprotected = false;

  private constructor(
    readonly store: BrowserStore,
    readonly vault: Vault,
    private readonly engine: () => string,
  ) {}

  static async open(dir: string, engine: () => string, log: (message: string) => void = () => {}): Promise<UserProfileData> {
    mkdirSync(dir, { recursive: true });
    const files = userProfileFiles(dir);
    const keys = new OsKeyProvider(files.vaultKey, files.vault, log);
    const vault = new Vault(files.vault, keys);
    await vault.open();
    const store = new BrowserStore(files.database, { vault });
    const data = new UserProfileData(store, vault, engine);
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
    const { out, push } = collector();
    typedSuggestions(query, tabs, this.engine(), push);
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

/**
 * The data layer of a window that belongs to no user profile, such as the window of an agent
 * session: it has no bookmarks and no history, keeps none, and suggests only what was typed
 * and the tabs of the window itself.
 */
export class NoStoredData implements DataLayer {
  constructor(private readonly engine: () => string) {}

  isBookmarked(): boolean {
    return false;
  }

  toggleBookmark(): void {
    /* nothing to keep */
  }

  recordVisit(): void {
    /* nothing to keep */
  }

  updateTitle(): void {
    /* nothing to keep */
  }

  suggest(text: string, tabs: { id: string; title: string; url: string }[]): Suggestion[] {
    const query = text.trim();
    if (!query) return [];
    const { out, push } = collector();
    typedSuggestions(query, tabs, this.engine(), push);
    return out.slice(0, 9);
  }
}
