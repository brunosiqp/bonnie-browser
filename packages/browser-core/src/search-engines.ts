import { isIP } from 'node:net';
import type { Db } from './db.js';
import type { SettingsRepository } from './settings.js';

export interface SearchEngine {
  id: string;
  name: string;
  /** Search URL template; `%s` is replaced by the encoded query. */
  searchUrl: string;
  /** Suggestions URL template, when the engine offers one. */
  suggestUrl: string | null;
  builtin: boolean;
}

export const DEFAULT_SEARCH_ENGINES: ReadonlyArray<{
  id: string;
  name: string;
  searchUrl: string;
  suggestUrl?: string;
}> = [
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    searchUrl: 'https://duckduckgo.com/?q=%s',
    suggestUrl: 'https://duckduckgo.com/ac/?q=%s&type=list',
  },
  {
    id: 'google',
    name: 'Google',
    searchUrl: 'https://www.google.com/search?q=%s',
    suggestUrl: 'https://suggestqueries.google.com/complete/search?client=firefox&q=%s',
  },
  {
    id: 'bing',
    name: 'Bing',
    searchUrl: 'https://www.bing.com/search?q=%s',
    suggestUrl: 'https://api.bing.com/osjson.aspx?query=%s',
  },
  {
    id: 'brave',
    name: 'Brave',
    searchUrl: 'https://search.brave.com/search?q=%s',
    suggestUrl: 'https://search.brave.com/api/suggest?q=%s',
  },
  {
    id: 'startpage',
    name: 'Startpage',
    searchUrl: 'https://www.startpage.com/sp/search?query=%s',
  },
];

export const DEFAULT_SEARCH_ENGINE_ID = 'duckduckgo';

export type ResolvedInput =
  | { kind: 'url'; url: string }
  | { kind: 'search'; url: string; query: string };

/** Fills a `%s` template with an encoded query. */
export function fillSearchTemplate(template: string, query: string): string {
  return template.split('%s').join(encodeURIComponent(query));
}

// Schemes that are navigated to as typed.
const PASSTHROUGH_SCHEMES = new Set(['about', 'bonnie', 'file', 'data', 'blob', 'view-source']);
const DOMAIN_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;

function isLocalName(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower.endsWith('.localhost');
}

function isIpLiteral(host: string): boolean {
  if (host.startsWith('[') && host.endsWith(']')) return isIP(host.slice(1, -1)) === 6;
  return isIP(host) === 4;
}

function isDomainName(host: string): boolean {
  const labels = host.replace(/\.$/, '').split('.');
  if (labels.length < 2 || host.length > 253) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label)) && TLD.test(labels[labels.length - 1]!);
}

function parseHttpUrl(text: string): string | null {
  try {
    const url = new URL(text);
    return url.hostname ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Classifies address-bar text. Returns the URL to navigate to, or null when
 * the text should be sent to a search engine instead.
 *
 * Bare hosts get `https://`, except `localhost`, `*.localhost`, IP literals
 * and single-label hosts with a port or path, which get `http://`.
 */
export function inputToUrl(text: string): string | null {
  const input = text.trim();
  if (!input) return null;

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(input)?.[1]?.toLowerCase();
  if (scheme === 'http' || scheme === 'https') {
    return /^https?:\/\/\S+$/i.test(input) ? parseHttpUrl(input) : null;
  }
  if (scheme && PASSTHROUGH_SCHEMES.has(scheme)) {
    if (scheme === 'file') {
      try {
        return new URL(input).href;
      } catch {
        return null;
      }
    }
    return /\s/.test(input) && scheme !== 'data' ? null : input;
  }

  if (/\s/.test(input)) return null;

  const authorityEnd = input.search(/[/?#]/);
  const authority = authorityEnd < 0 ? input : input.slice(0, authorityEnd);
  const rest = authorityEnd < 0 ? '' : input.slice(authorityEnd);
  if (!authority || authority.includes('@')) return null;

  const portMatch = /:(\d{1,5})$/.exec(authority);
  if (portMatch && Number(portMatch[1]) > 65535) return null;
  const host = portMatch ? authority.slice(0, -portMatch[0].length) : authority;
  if (!host) return null;

  if (isLocalName(host) || isIpLiteral(host)) return parseHttpUrl(`http://${input}`);
  if (isDomainName(host)) return parseHttpUrl(`https://${input}`);
  // Intranet-style single label: only when a port or path makes the intent explicit.
  if (DOMAIN_LABEL.test(host) && (portMatch || rest.startsWith('/'))) return parseHttpUrl(`http://${input}`);
  return null;
}

/** Turns address-bar text into a navigation target using the given search template. */
export function resolveInput(text: string, searchUrlTemplate: string): ResolvedInput {
  const query = text.trim();
  if (!query) return { kind: 'url', url: 'about:blank' };
  const url = inputToUrl(query);
  if (url) return { kind: 'url', url };
  return { kind: 'search', url: fillSearchTemplate(searchUrlTemplate, query), query };
}

interface Row {
  id: string;
  name: string;
  search_url: string;
  suggest_url: string | null;
  builtin: number;
}

function toEngine(row: Row): SearchEngine {
  return {
    id: row.id,
    name: row.name,
    searchUrl: row.search_url,
    suggestUrl: row.suggest_url,
    builtin: row.builtin === 1,
  };
}

function assertTemplate(template: string, what: string): void {
  if (!template.includes('%s')) throw new Error(`${what} must contain %s`);
  const probe = parseHttpUrl(fillSearchTemplate(template, 'x'));
  if (!probe || !/^https?:/.test(probe)) throw new Error(`${what} must be an http(s) URL`);
}

export class SearchEnginesRepository {
  constructor(
    private readonly db: Db,
    private readonly settings: SettingsRepository,
  ) {}

  list(): SearchEngine[] {
    return this.db.all<Row>('SELECT * FROM search_engines ORDER BY position, name').map(toEngine);
  }

  get(id: string): SearchEngine | null {
    const row = this.db.get<Row>('SELECT * FROM search_engines WHERE id = ?', [id]);
    return row ? toEngine(row) : null;
  }

  /** Adds a custom engine. The id is derived from the name when omitted. */
  add(engine: { id?: string; name: string; searchUrl: string; suggestUrl?: string | null }): SearchEngine {
    assertTemplate(engine.searchUrl, 'Search URL');
    if (engine.suggestUrl) assertTemplate(engine.suggestUrl, 'Suggestions URL');
    const base =
      engine.id ??
      (engine.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') ||
        'engine');
    let id = base;
    if (engine.id === undefined) for (let n = 2; this.get(id); n++) id = `${base}-${n}`;
    else if (this.get(id)) throw new Error(`Search engine already exists: ${id}`);
    const position =
      this.db.get<{ p: number | null }>('SELECT MAX(position) + 1 AS p FROM search_engines')?.p ?? 0;
    this.db.run(
      'INSERT INTO search_engines (id, name, search_url, suggest_url, builtin, position) VALUES (?, ?, ?, ?, 0, ?)',
      [id, engine.name, engine.searchUrl, engine.suggestUrl || null, position],
    );
    return this.get(id)!;
  }

  update(id: string, changes: { name?: string; searchUrl?: string; suggestUrl?: string | null }): SearchEngine {
    const current = this.get(id);
    if (!current) throw new Error(`Unknown search engine: ${id}`);
    const next = {
      name: changes.name ?? current.name,
      searchUrl: changes.searchUrl ?? current.searchUrl,
      suggestUrl: changes.suggestUrl === undefined ? current.suggestUrl : changes.suggestUrl || null,
    };
    assertTemplate(next.searchUrl, 'Search URL');
    if (next.suggestUrl) assertTemplate(next.suggestUrl, 'Suggestions URL');
    this.db.run('UPDATE search_engines SET name = ?, search_url = ?, suggest_url = ? WHERE id = ?', [
      next.name,
      next.searchUrl,
      next.suggestUrl,
      id,
    ]);
    return this.get(id)!;
  }

  /** Removes an engine. The last remaining engine cannot be removed. */
  remove(id: string): boolean {
    return this.db.transaction(() => {
      if (!this.get(id)) return false;
      if (this.list().length <= 1) throw new Error('At least one search engine is required');
      this.db.run('DELETE FROM search_engines WHERE id = ?', [id]);
      if (this.settings.get('searchEngine') === id) this.settings.reset('searchEngine');
      return true;
    });
  }

  /** The engine selected in settings, falling back to the first available one. */
  getDefault(): SearchEngine {
    const engine =
      this.get(this.settings.get('searchEngine')) ?? this.get(DEFAULT_SEARCH_ENGINE_ID) ?? this.list()[0];
    if (!engine) throw new Error('No search engine is configured');
    return engine;
  }

  setDefault(id: string): void {
    if (!this.get(id)) throw new Error(`Unknown search engine: ${id}`);
    this.settings.set('searchEngine', id);
  }

  private engineOrDefault(engineId?: string): SearchEngine {
    if (engineId === undefined) return this.getDefault();
    const engine = this.get(engineId);
    if (!engine) throw new Error(`Unknown search engine: ${engineId}`);
    return engine;
  }

  buildSearchUrl(query: string, engineId?: string): string {
    return fillSearchTemplate(this.engineOrDefault(engineId).searchUrl, query);
  }

  /** Null when the engine has no suggestions endpoint. */
  buildSuggestUrl(query: string, engineId?: string): string | null {
    const template = this.engineOrDefault(engineId).suggestUrl;
    return template ? fillSearchTemplate(template, query) : null;
  }

  /** Decides whether address-bar text is a URL or a search with the default engine. */
  resolveInput(text: string): ResolvedInput {
    return resolveInput(text, this.getDefault().searchUrl);
  }
}
