/**
 * A small, dependency-free HTML to Markdown converter. It is intentionally
 * simple: it tokenizes the markup, keeps the structure that matters for
 * reading (headings, paragraphs, lists, links, images, emphasis, code, quotes,
 * rules, simple tables) and drops everything else.
 */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  euro: '€',
  pound: '£',
  deg: '°',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

type Token =
  | { kind: 'text'; text: string }
  | { kind: 'open'; tag: string; attrs: Record<string, string>; selfClosing: boolean }
  | { kind: 'close'; tag: string };

const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head', 'iframe', 'canvas', 'select']);
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'wbr']);

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const name = (match[1] as string).toLowerCase();
    attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

export function tokenizeHtml(html: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  const length = html.length;
  while (position < length) {
    const open = html.indexOf('<', position);
    if (open === -1) {
      tokens.push({ kind: 'text', text: html.slice(position) });
      break;
    }
    if (open > position) tokens.push({ kind: 'text', text: html.slice(position, open) });
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      position = end === -1 ? length : end + 3;
      continue;
    }
    if (html[open + 1] === '!' || html[open + 1] === '?') {
      const end = html.indexOf('>', open);
      position = end === -1 ? length : end + 1;
      continue;
    }
    const tagMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(open, open + 64));
    if (!tagMatch) {
      tokens.push({ kind: 'text', text: '<' });
      position = open + 1;
      continue;
    }
    // Find the end of the tag while respecting quoted attribute values.
    let cursor = open + tagMatch[0].length;
    let quote: string | null = null;
    while (cursor < length) {
      const char = html[cursor] as string;
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
      cursor += 1;
    }
    const tag = (tagMatch[2] as string).toLowerCase();
    const inner = html.slice(open + tagMatch[0].length, cursor);
    position = Math.min(length, cursor + 1);
    if (tagMatch[1] === '/') {
      tokens.push({ kind: 'close', tag });
      continue;
    }
    const selfClosing = VOID_TAGS.has(tag) || /\/\s*$/.test(inner);
    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closing = new RegExp(`</${tag}\\s*>`, 'i').exec(html.slice(position));
      position = closing ? position + closing.index + closing[0].length : length;
      continue;
    }
    tokens.push({ kind: 'open', tag, attrs: parseAttributes(inner), selfClosing });
  }
  return tokens;
}

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'figure', 'figcaption',
  'form', 'fieldset', 'address', 'details', 'summary', 'dl', 'dt', 'dd', 'table',
]);

function escapeText(text: string): string {
  return text.replace(/([\\`*_[\]])/g, '\\$1');
}

function resolveUrl(href: string, baseUrl: string | undefined): string {
  const trimmed = href.trim();
  if (!trimmed) return '';
  if (/^\s*javascript:/i.test(trimmed)) return '';
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

interface ListState {
  ordered: boolean;
  counter: number;
}

export interface MarkdownOptions {
  /** Used to make relative links and image sources absolute. */
  baseUrl?: string;
}

/** Converts an HTML document or fragment to Markdown. */
export function htmlToMarkdown(html: string, options: MarkdownOptions = {}): string {
  const tokens = tokenizeHtml(html);
  let out = '';
  const lists: ListState[] = [];
  const links: Array<{ href: string; start: number }> = [];
  let pre = 0;
  let quoteDepth = 0;
  let cells: string[] | null = null;
  let cellStart = 0;
  let rowIsHeader = false;
  let tableRows = 0;

  const linePrefix = (): string => '> '.repeat(quoteDepth);
  const block = (): void => {
    if (cells) return;
    out = out.replace(/[ \t]+$/, '');
    if (out === '') return;
    if (!out.endsWith('\n\n')) out += out.endsWith('\n') ? '\n' : '\n\n';
    out += linePrefix();
  };
  const newline = (): void => {
    if (cells) {
      out += ' ';
      return;
    }
    out = out.replace(/[ \t]+$/, '');
    if (out !== '' && !out.endsWith('\n')) out += '\n';
    out += linePrefix();
  };
  const inline = (marker: string): void => {
    out += marker;
  };

  for (const token of tokens) {
    if (token.kind === 'text') {
      if (pre > 0) {
        out += decodeEntities(token.text);
        continue;
      }
      let text = decodeEntities(token.text).replace(/\s+/g, ' ');
      if (text === ' ' && (out === '' || /[\s]$/.test(out))) continue;
      if (out === '' || out.endsWith('\n') || out.endsWith('> ') || /(^|\n)\s*([-*]|\d+\.) $/.test(out)) {
        text = text.replace(/^ /, '');
      }
      out += escapeText(text);
      continue;
    }

    if (token.kind === 'open') {
      const { tag, attrs } = token;
      if (/^h[1-6]$/.test(tag)) {
        block();
        out += `${'#'.repeat(Number(tag[1]))} `;
      } else if (tag === 'br') {
        if (pre > 0) out += '\n';
        else newline();
      } else if (tag === 'hr') {
        block();
        out += '---';
        block();
      } else if (tag === 'ul' || tag === 'ol') {
        if (lists.length === 0) block();
        lists.push({ ordered: tag === 'ol', counter: Number(attrs['start'] ?? 1) || 1 });
      } else if (tag === 'li') {
        const list = lists[lists.length - 1];
        newline();
        out += '  '.repeat(Math.max(0, lists.length - 1));
        out += list?.ordered ? `${list.counter++}. ` : '- ';
      } else if (tag === 'blockquote') {
        block();
        quoteDepth += 1;
        out += '> ';
      } else if (tag === 'pre') {
        block();
        out += '```\n';
        pre += 1;
      } else if (tag === 'code') {
        if (pre === 0) inline('`');
      } else if (tag === 'strong' || tag === 'b') inline('**');
      else if (tag === 'em' || tag === 'i') inline('*');
      else if (tag === 'del' || tag === 's' || tag === 'strike') inline('~~');
      else if (tag === 'a') {
        const href = resolveUrl(attrs['href'] ?? '', options.baseUrl);
        links.push({ href, start: out.length });
        if (href) inline('[');
      } else if (tag === 'img') {
        const src = resolveUrl(attrs['src'] ?? '', options.baseUrl);
        if (src && !src.startsWith('data:')) out += `![${escapeText(attrs['alt'] ?? '')}](${src})`;
      } else if (tag === 'tr') {
        newline();
        cells = [];
        rowIsHeader = false;
      } else if (tag === 'th' || tag === 'td') {
        if (tag === 'th') rowIsHeader = true;
        cellStart = out.length;
      } else if (tag === 'table') {
        block();
        tableRows = 0;
      } else if (tag === 'title') {
        // Only reached for fragments: a document's <head> is skipped as a whole.
        block();
        out += '# ';
      } else if (BLOCK_TAGS.has(tag)) {
        block();
      }
      continue;
    }

    const tag = token.tag;
    if (/^h[1-6]$/.test(tag) || tag === 'title') block();
    else if (tag === 'ul' || tag === 'ol') {
      lists.pop();
      if (lists.length === 0) block();
    } else if (tag === 'blockquote') {
      quoteDepth = Math.max(0, quoteDepth - 1);
      block();
    } else if (tag === 'pre') {
      pre = Math.max(0, pre - 1);
      if (!out.endsWith('\n')) out += '\n';
      out += '```';
      block();
    } else if (tag === 'code') {
      if (pre === 0) inline('`');
    } else if (tag === 'strong' || tag === 'b') inline('**');
    else if (tag === 'em' || tag === 'i') inline('*');
    else if (tag === 'del' || tag === 's' || tag === 'strike') inline('~~');
    else if (tag === 'a') {
      const link = links.pop();
      if (link?.href) {
        const label = out.slice(link.start + 1).trim();
        out = label ? `${out.slice(0, link.start)}[${label}](${link.href})` : out.slice(0, link.start);
      }
    } else if (tag === 'th' || tag === 'td') {
      if (cells) {
        cells.push(out.slice(cellStart).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
        out = out.slice(0, cellStart);
      }
    } else if (tag === 'tr') {
      if (cells && cells.length > 0) {
        const row = cells;
        cells = null;
        out += `| ${row.join(' | ')} |`;
        if (rowIsHeader || tableRows === 0) {
          out += `\n${linePrefix()}| ${row.map(() => '---').join(' | ')} |`;
        }
        tableRows += 1;
      }
      cells = null;
    } else if (tag === 'table') {
      cells = null;
      block();
    } else if (tag === 'p' || BLOCK_TAGS.has(tag)) {
      block();
    }
  }

  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/(^|\n)(> )+(?=\n|$)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .concat('\n');
}
