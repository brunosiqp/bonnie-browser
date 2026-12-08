import type { PageBridge } from '../../../shared/page-api';

declare global {
  interface Window {
    bonniePage?: PageBridge;
  }
}

export function call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
  if (!window.bonniePage) return Promise.reject(new Error('Internal bridge unavailable'));
  return window.bonniePage.call<T>(method, ...args);
}

export function subscribe(listener: (event: { type: string; [key: string]: unknown }) => void): () => void {
  return window.bonniePage?.on(listener) ?? (() => undefined);
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

const TILE_COLORS = ['#3b6cf6', '#7a4ff0', '#ff7a59', '#12a594', '#e5484d', '#d9822b', '#0091ff', '#8e4ec6', '#46a758', '#e54666'];

export function tileColor(text: string): string {
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return TILE_COLORS[hash % TILE_COLORS.length]!;
}

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}