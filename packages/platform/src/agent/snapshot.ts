import type { PageDriver } from '../automation/page-driver.js';
import { withPageLib } from '../automation/page-lib.js';

export interface SnapshotElement {
  /** Number the model uses to refer to the element. */
  ref: number;
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  inputType?: string;
  options?: string[];
  href?: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  elements: SnapshotElement[];
  /** Visible text of the page, truncated. */
  text: string;
}

export interface SnapshotOptions {
  maxElements?: number;
  maxTextChars?: number;
}

/**
 * Collects the interactive elements of the active page with their accessible
 * role, name and value. Password values are never read from the page.
 */
export async function capturePageSnapshot(driver: PageDriver, options: SnapshotOptions = {}): Promise<PageSnapshot> {
  const maxElements = Math.max(1, Math.min(options.maxElements ?? 200, 1000));
  const maxText = Math.max(0, Math.min(options.maxTextChars ?? 4000, 50_000));
  return driver.evaluate<PageSnapshot>(withPageLib(`return __bn.snapshot(${maxElements}, ${maxText});`));
}

function quote(value: string): string {
  return JSON.stringify(value);
}

export function formatSnapshotElement(element: SnapshotElement): string {
  const parts = [`[${element.ref}]`, element.role, quote(element.name)];
  if (element.inputType && element.role === 'textbox') parts.push(`type=${element.inputType}`);
  if (element.value !== undefined) parts.push(`value=${quote(element.value)}`);
  if (element.checked !== undefined) parts.push(element.checked ? 'checked' : 'unchecked');
  if (element.options?.length) parts.push(`options=[${element.options.map(quote).join(', ')}]`);
  if (element.href) parts.push(`href=${quote(element.href)}`);
  if (element.disabled) parts.push('disabled');
  return parts.join(' ');
}

/** Renders the snapshot as the compact text shown to the model. */
export function formatSnapshot(snapshot: PageSnapshot, options: { includeText?: boolean } = {}): string {
  const lines = [`URL: ${snapshot.url}`, `Title: ${snapshot.title}`, 'Interactive elements:'];
  if (snapshot.elements.length === 0) lines.push('(none)');
  for (const element of snapshot.elements) lines.push(formatSnapshotElement(element));
  if (options.includeText !== false && snapshot.text) lines.push('Page text:', snapshot.text);
  return lines.join('\n');
}
