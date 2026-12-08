import { app, net, type Session } from 'electron';
import { existsSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { INTERNAL_SCHEME, type InternalPage } from '../shared/types';

const PAGES: readonly InternalPage[] = [
  'newtab',
  'settings',
  'history',
  'bookmarks',
  'downloads',
  'passwords',
  'extensions',
  'dashboard',
  'diagnostics',
  'about',
];

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https: http:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function internalUrl(page: InternalPage, query = ''): string {
  return `${INTERNAL_SCHEME}://${page}/${query}`;
}

export function isInternalUrl(url: string): boolean {
  return url.startsWith(`${INTERNAL_SCHEME}://`);
}

export function isKnownInternalPage(host: string): host is InternalPage {
  return (PAGES as readonly string[]).includes(host);
}

/**
 * Serves the internal pages (`bonnie://newtab/`, `bonnie://settings/`, ...).
 * In development the request is forwarded to the renderer dev server; in a packaged
 * build files are read from the renderer output directory.
 */
export function registerInternalProtocol(session: Session, rendererDir: string): void {
  const devServer = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'];
  session.protocol.handle(INTERNAL_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (!isKnownInternalPage(url.hostname)) {
      return new Response('Not found', { status: 404 });
    }
    const isDocument = url.pathname === '/' || url.pathname === '';
    if (devServer) {
      const target = isDocument ? '/pages.html' : url.pathname + url.search;
      return net.fetch(new URL(target, devServer).toString());
    }
    const relative = isDocument ? 'pages.html' : normalize(decodeURIComponent(url.pathname));
    const file = join(rendererDir, relative);
    if (!file.startsWith(rendererDir + sep) || !existsSync(file)) {
      return new Response('Not found', { status: 404 });
    }
    const response = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(response.headers);
    if (extname(file) === '.html') {
      headers.set('Content-Security-Policy', CSP);
      headers.set('X-Content-Type-Options', 'nosniff');
    }
    return new Response(response.body, { status: response.status, headers });
  });
}
