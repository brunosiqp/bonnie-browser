import type { SecretScope } from '@bonnie/vault';
import type { BrowserController, PageEntry } from '../engine/controller.js';
import { keyboardShortcut, mouseClick, scroll, typeText } from '../engine/input.js';
import { delay } from '../util/ids.js';
import { withPageLib } from './page-lib.js';

/** How a step points at an element: CSS selector, accessible role and name, or a snapshot reference. */
export type Target =
  | { selector: string; index?: number }
  | { role: string; name?: string; exact?: boolean; index?: number }
  | { ref: number };

export type StepErrorCode = 'not_found' | 'invalid' | 'timeout' | 'assertion' | 'navigation' | 'secret';

/** A deterministic step could not be carried out. */
export class StepError extends Error {
  constructor(
    readonly code: StepErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StepError';
  }
}

export function describeTarget(target: Target): string {
  if ('ref' in target) return `element [${target.ref}]`;
  if ('selector' in target) return `selector ${target.selector}`;
  return `${target.role}${target.name !== undefined ? ` "${target.name}"` : ''}`;
}

export interface PageDriverOptions {
  /** Placeholders in typed text are resolved against this scope, for the URL of the page, right before typing. */
  scope?: SecretScope;
  /** Default time to wait for an element, in milliseconds. */
  timeoutMs?: number;
}

const CONTEXT_LOST = /context was destroyed|Cannot find context|Inspected target navigated|Session with given id not found/i;

/**
 * Deterministic page operations over the DevTools Protocol, shared by the login
 * executor, the agent, tasks and site actions. Text typed through `fill` and
 * `type` is the only place where secret placeholders become real values.
 */
export class PageDriver {
  readonly scope: SecretScope | undefined;
  private readonly timeoutMs: number;

  constructor(
    readonly controller: BrowserController,
    options: PageDriverOptions = {},
  ) {
    this.scope = options.scope;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  page(): PageEntry {
    return this.controller.requireActivePage();
  }

  /** Evaluates an expression, retrying while a navigation replaces the execution context. */
  async evaluate<T>(expression: string, options: { awaitPromise?: boolean; timeoutMs?: number } = {}): Promise<T> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        return await this.controller.evaluate<T>(this.page(), expression, options);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!CONTEXT_LOST.test(message) || Date.now() > deadline) throw error;
        await delay(100);
      }
    }
  }

  async url(): Promise<string> {
    try {
      return await this.evaluate<string>('location.href');
    } catch {
      return this.page().url;
    }
  }

  async goto(url: string, timeoutMs = 30_000): Promise<void> {
    try {
      await this.controller.navigate(this.page(), url, { timeoutMs, partialOnTimeout: true });
    } catch (error) {
      throw new StepError('navigation', error instanceof Error ? error.message : String(error));
    }
    await this.settle(2000);
  }

  /** Waits until the document finished loading and the URL stopped changing. */
  async settle(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    let stable = 0;
    while (Date.now() < deadline) {
      let state = '';
      try {
        state = await this.controller.evaluate<string>(this.page(), "document.readyState + '|' + location.href");
      } catch {
        state = '';
      }
      stable = state.startsWith('complete') && state === last ? stable + 1 : 0;
      last = state;
      if (stable >= 2) return;
      await delay(80);
    }
  }

  /** Waits for a visible element and returns the centre of its box, scrolled into view. */
  async locate(target: Target, timeoutMs = this.timeoutMs): Promise<{ x: number; y: number; obscured: boolean }> {
    // The point returned is one where the element is the hit target. When
    // something else covers the whole element (a fixed banner, an overlay)
    // the centre is returned with `obscured` set.
    const expression = withPageLib(`
      const found = __bn.pick(${JSON.stringify(target)}, true);
      if (found.invalid) return { invalid: found.invalid };
      if (!found.node) return null;
      const node = found.node;
      node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = node.getBoundingClientRect();
      const clear = (x, y) => {
        const top = document.elementFromPoint(x, y);
        return Boolean(top) && (top === node || node.contains(top) || (top.tagName === 'LABEL' && top.control === node));
      };
      for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
          const x = rect.left + rect.width * fx;
          const y = rect.top + rect.height * fy;
          if (clear(x, y)) return { x, y, obscured: false };
        }
      }
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, obscured: true };
    `);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.evaluate<{ x: number; y: number; obscured?: boolean; invalid?: string } | null>(expression);
      if (found?.invalid) throw new StepError('invalid', `Invalid target (${describeTarget(target)}): ${found.invalid}`);
      if (found) return { x: found.x, y: found.y, obscured: found.obscured === true };
      if (Date.now() >= deadline) throw new StepError('not_found', `No visible element matches ${describeTarget(target)}.`);
      await delay(100);
    }
  }

  async exists(target: Target): Promise<boolean> {
    const found = await this.evaluate<{ node?: boolean; invalid?: string }>(
      withPageLib(`const found = __bn.pick(${JSON.stringify(target)}, true); return found.invalid ? found : { node: Boolean(found.node) };`),
    );
    if (found.invalid) throw new StepError('invalid', `Invalid target (${describeTarget(target)}): ${found.invalid}`);
    return found.node === true;
  }

  async click(target: Target, timeoutMs?: number): Promise<void> {
    const point = await this.locate(target, timeoutMs);
    if (point.obscured) {
      // A pointer click would land on whatever covers the element; activate it directly instead.
      await this.evaluate(
        withPageLib(`const found = __bn.pick(${JSON.stringify(target)}, true); if (found.node) found.node.click(); return Boolean(found.node);`),
      );
    } else {
      await mouseClick(this.controller.sender(this.page()), this.controller.pointer, point.x, point.y);
    }
    await delay(40);
    await this.settle(3000);
  }

  /** Resolves secret placeholders for the current page. Never call it for anything but typing. */
  private async resolveSecrets(text: string): Promise<string> {
    if (!this.scope || !text.includes('<secret>')) return text;
    try {
      return this.scope.resolve(text, await this.url());
    } catch (error) {
      throw new StepError('secret', error instanceof Error ? error.message : 'The secret cannot be used here.');
    }
  }

  /**
   * Hides what is typed into the focused field from screenshots, the live
   * view and recordings by rendering its characters as dots.
   */
  private async concealFocused(): Promise<void> {
    await this.evaluate(
      `(() => {
        const el = document.activeElement;
        if (el && el !== document.body && el.style) el.style.setProperty('-webkit-text-security', 'disc', 'important');
      })()`,
    ).catch(() => undefined);
  }

  /**
   * Replaces the content of a field with `text`. Text that carries a secret
   * placeholder, or is flagged `sensitive`, is concealed on screen.
   */
  async fill(target: Target, text: string, timeoutMs?: number, options: { sensitive?: boolean } = {}): Promise<void> {
    await this.locate(target, timeoutMs);
    const kind = await this.evaluate<string>(
      withPageLib(`
        const found = __bn.pick(${JSON.stringify(target)}, true);
        const el = found.node;
        if (!el) return 'missing';
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (tag === 'select') return 'select';
        if (tag === 'input' && ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(type)) return 'direct';
        el.focus();
        if (typeof el.select === 'function') el.select();
        else if (el.isContentEditable) document.getSelection().selectAllChildren(el);
        return document.activeElement === el ? 'typed' : 'unfocused';
      `),
    );
    if (kind === 'missing') throw new StepError('not_found', `No visible element matches ${describeTarget(target)}.`);
    if (kind === 'select') return this.select(target, text);
    const value = await this.resolveSecrets(text);
    if (kind === 'direct') {
      await this.setValue(target, value);
      return;
    }
    if (kind === 'unfocused') {
      const point = await this.locate(target, timeoutMs);
      await mouseClick(this.controller.sender(this.page()), this.controller.pointer, point.x, point.y);
      await keyboardShortcut(this.controller.sender(this.page()), ['Control', 'a']);
    }
    const send = this.controller.sender(this.page());
    await keyboardShortcut(send, ['Backspace']);
    if (options.sensitive || text.includes('<secret>')) await this.concealFocused();
    await typeText(send, value);
  }

  /** Types into whatever has focus. */
  async type(text: string): Promise<void> {
    const value = await this.resolveSecrets(text);
    if (text.includes('<secret>')) await this.concealFocused();
    await typeText(this.controller.sender(this.page()), value);
  }

  private async setValue(target: Target, value: string): Promise<void> {
    await this.evaluate(
      withPageLib(`
        const el = __bn.pick(${JSON.stringify(target)}, true).node;
        if (!el) return false;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      `),
    );
  }

  /** Chooses the option of a `<select>` whose value or label matches. */
  async select(target: Target, value: string, timeoutMs?: number): Promise<void> {
    await this.locate(target, timeoutMs);
    const outcome = await this.evaluate<string>(
      withPageLib(`
        const el = __bn.pick(${JSON.stringify(target)}, true).node;
        if (!el || el.tagName !== 'SELECT') return 'not_select';
        const wanted = ${JSON.stringify(value)};
        const lower = wanted.toLowerCase();
        const options = Array.from(el.options);
        const option = options.find((item) => item.value === wanted)
          || options.find((item) => __bn.norm(item.textContent).toLowerCase() === lower)
          || options.find((item) => item.value.toLowerCase() === lower);
        if (!option) return 'no_option';
        el.value = option.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'ok';
      `),
    );
    if (outcome === 'not_select') throw new StepError('invalid', `${describeTarget(target)} is not a select element.`);
    if (outcome === 'no_option') throw new StepError('not_found', `No option "${value}" in ${describeTarget(target)}.`);
  }

  async press(key: string): Promise<void> {
    await keyboardShortcut(this.controller.sender(this.page()), [key]);
    await delay(40);
    await this.settle(3000);
  }

  async scrollBy(deltaY: number): Promise<void> {
    const size = await this.evaluate<{ width: number; height: number }>('({ width: innerWidth, height: innerHeight })');
    await scroll(this.controller.sender(this.page()), this.controller.pointer, {
      x: Math.round(size.width / 2),
      y: Math.round(size.height / 2),
      deltaY,
    });
    await delay(120);
  }

  /** Text of the first match, or `null` when nothing matches. */
  async textOf(target: Target, attribute?: string): Promise<string | null> {
    return this.evaluate<string | null>(
      withPageLib(`
        const found = __bn.pick(${JSON.stringify(target)}, false);
        if (!found.node) return null;
        const el = found.node;
        const attribute = ${JSON.stringify(attribute ?? null)};
        if (attribute === 'value') return String(el.value == null ? '' : el.value);
        if (attribute) return el.getAttribute(attribute);
        return __bn.norm(el.innerText || el.textContent);
      `),
    );
  }

  /**
   * Structured extraction: one record per match, each field read from a
   * selector relative to the match (or from the match itself).
   */
  async extractAll(
    target: Target,
    fields?: Record<string, { selector?: string; attribute?: string }>,
    attribute?: string,
  ): Promise<unknown[]> {
    const found = await this.evaluate<{ invalid?: string; rows?: unknown[] }>(
      withPageLib(`
        const found = __bn.resolve(${JSON.stringify(target)});
        if (found.invalid) return { invalid: found.invalid };
        const fields = ${JSON.stringify(fields ?? null)};
        const attribute = ${JSON.stringify(attribute ?? null)};
        const read = (el, attr) => {
          if (!el) return null;
          if (attr === 'value') return String(el.value == null ? '' : el.value);
          if (attr) return el.getAttribute(attr);
          return __bn.norm(el.innerText || el.textContent);
        };
        const rows = found.nodes.slice(0, 5000).map((node) => {
          if (!fields) return read(node, attribute);
          const row = {};
          for (const [name, field] of Object.entries(fields)) {
            let el = node;
            if (field.selector) { try { el = node.querySelector(field.selector); } catch (error) { el = null; } }
            row[name] = read(el, field.attribute);
          }
          return row;
        });
        return { rows };
      `),
    );
    if (found.invalid) throw new StepError('invalid', `Invalid target (${describeTarget(target)}): ${found.invalid}`);
    return found.rows ?? [];
  }

  /** A locator for the element that is expected to survive reloads. Used by self-healing. */
  async stableTargetOf(target: Target): Promise<Target | null> {
    return this.evaluate<Target | null>(
      withPageLib(`const found = __bn.pick(${JSON.stringify(target)}, false); return found.node ? __bn.stableTarget(found.node) : null;`),
    );
  }

  async waitForUrl(pattern: string, timeoutMs = this.timeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const url = await this.url();
      if (url.includes(pattern)) return;
      if (Date.now() >= deadline) throw new StepError('timeout', `The URL never contained "${pattern}" (last: ${url}).`);
      await delay(100);
    }
  }
}
