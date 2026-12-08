import type { ImportedPassword } from './types.js';

/** RFC 4180 style parser: quoted fields, doubled quotes, embedded commas and newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let started = false;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const endRow = (): void => {
    if (started || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    row = [];
    field = '';
    started = false;
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += char;
    } else if (char === '"' && field === '') {
      quoted = true;
      started = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
      started = true;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i++;
      endRow();
    } else {
      field += char;
      started = true;
    }
  }
  endRow();
  return rows;
}

/**
 * Parses the password CSV exported by Chromium-based browsers
 * (`name,url,username,password,note`). Columns are located by header name,
 * so their order and the presence of `note` do not matter. Rows without a
 * password are skipped.
 */
export function parsePasswordsCsv(text: string): ImportedPassword[] {
  const rows = parseCsv(text);
  const header = rows[0]?.map((cell) => cell.trim().toLowerCase());
  if (!header) return [];
  const column = (name: string): number => header.indexOf(name);
  const index = {
    name: column('name'),
    url: column('url'),
    username: column('username'),
    password: column('password'),
    note: column('note'),
  };
  if (index.url < 0 || index.username < 0 || index.password < 0) {
    throw new Error('Unrecognised password CSV: expected url, username and password columns');
  }
  const cell = (row: string[], at: number): string => (at >= 0 ? (row[at] ?? '') : '');
  const out: ImportedPassword[] = [];
  for (const row of rows.slice(1)) {
    const password = cell(row, index.password);
    if (password === '') continue;
    out.push({
      name: cell(row, index.name),
      url: cell(row, index.url).trim(),
      username: cell(row, index.username),
      password,
      note: cell(row, index.note),
    });
  }
  return out;
}
