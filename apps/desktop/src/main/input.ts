/** Address bar input resolution: decides whether typed text is a URL or a search. */

export interface SearchEngine {
  id: string;
  name: string;
  searchUrl: string;
}

export const SEARCH_ENGINES: readonly SearchEngine[] = [
  { id: 'duckduckgo', name: 'DuckDuckGo', searchUrl: 'https://duckduckgo.com/?q=%s' },
  { id: 'google', name: 'Google', searchUrl: 'https://www.google.com/search?q=%s' },
  { id: 'bing', name: 'Bing', searchUrl: 'https://www.bing.com/search?q=%s' },
  { id: 'brave', name: 'Brave Search', searchUrl: 'https://search.brave.com/search?q=%s' },
  { id: 'startpage', name: 'Startpage', searchUrl: 'https://www.startpage.com/do/search?q=%s' },
];

const SCHEME_RE = /^(https?|file|about|bonnie|data|blob|view-source|chrome-extension):/i;
const HOST_RE = /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?([/?#].*)?$/i;
const LOCAL_RE = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?([/?#].*)?$/i;

export function searchUrlFor(text: string, engineId: string): string {
  const engine = SEARCH_ENGINES.find((e) => e.id === engineId) ?? SEARCH_ENGINES[0]!;
  return engine.searchUrl.replace('%s', encodeURIComponent(text));
}

export function resolveInput(raw: string, engineId: string): string {
  const text = raw.trim();
  if (!text) return 'about:blank';
  if (SCHEME_RE.test(text)) return text;
  if (!/\s/.test(text)) {
    if (LOCAL_RE.test(text)) return `http://${text}`;
    if (HOST_RE.test(text)) return `https://${text}`;
  }
  return searchUrlFor(text, engineId);
}

export function looksLikeUrl(raw: string): boolean {
  const text = raw.trim();
  return SCHEME_RE.test(text) || (!/\s/.test(text) && (LOCAL_RE.test(text) || HOST_RE.test(text)));
}
