/**
 * JavaScript evaluated inside the page. It defines `__bn`, a small library
 * used to compute accessible roles and names, to locate elements and to
 * collect the interactive element snapshot. It is plain ES2017 and keeps no
 * state in the page besides the `data-bonnie-ref` attributes of a snapshot.
 */
export const PAGE_LIB = String.raw`
const __bn = (() => {
  const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  };
  const roleOf = (el) => {
    const explicit = norm(el.getAttribute('role')).split(' ')[0];
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'option') return 'option';
    if (tag === 'img') return 'img';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'search') return 'searchbox';
      if (type === 'number') return 'spinbutton';
      if (type === 'hidden') return 'none';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'generic';
  };
  const ownText = (el) => norm(el.innerText || el.textContent).slice(0, 120);
  const nameOf = (el) => {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = norm(labelledBy.split(/\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? ref.innerText || ref.textContent : '';
      }).join(' '));
      if (text) return text.slice(0, 120);
    }
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria.slice(0, 120);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) {
        return norm(el.value || type).slice(0, 120);
      }
      if (el.labels && el.labels.length) {
        const text = norm(Array.from(el.labels).map((label) => label.innerText || label.textContent).join(' '));
        if (text) return text.slice(0, 120);
      }
      const placeholder = norm(el.getAttribute('placeholder'));
      if (placeholder) return placeholder.slice(0, 120);
      const title = norm(el.getAttribute('title'));
      if (title) return title.slice(0, 120);
      return norm(el.getAttribute('name')).slice(0, 120);
    }
    if (tag === 'img') return norm(el.getAttribute('alt') || el.getAttribute('title')).slice(0, 120);
    return ownText(el) || norm(el.getAttribute('title')).slice(0, 120);
  };
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[role=switch],' +
    '[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const allByRole = (role, name, exact) => {
    const wanted = norm(name).toLowerCase();
    const out = [];
    const nodes = document.querySelectorAll(role === 'heading' || role === 'img' ? 'h1,h2,h3,h4,h5,h6,img,[role]' : INTERACTIVE + ',[role]');
    for (const el of nodes) {
      if (roleOf(el) !== role) continue;
      if (name !== undefined && name !== null) {
        const actual = nameOf(el).toLowerCase();
        if (exact ? actual !== wanted : !actual.includes(wanted)) continue;
      }
      out.push(el);
    }
    return out;
  };
  /** Returns { nodes } or { invalid: message }. */
  const resolve = (target) => {
    try {
      if (target.ref !== undefined) {
        return { nodes: Array.from(document.querySelectorAll('[data-bonnie-ref="' + Number(target.ref) + '"]')) };
      }
      if (target.selector !== undefined) return { nodes: Array.from(document.querySelectorAll(target.selector)) };
      if (target.role !== undefined) {
        return { nodes: allByRole(String(target.role).toLowerCase(), target.name, target.exact === true) };
      }
    } catch (error) {
      return { invalid: String(error && error.message || error) };
    }
    return { invalid: 'The target needs a selector, a role or a ref.' };
  };
  const pick = (target, visibleOnly) => {
    const found = resolve(target);
    if (found.invalid) return found;
    const nodes = visibleOnly ? found.nodes.filter(isVisible) : found.nodes;
    return { node: nodes[target.index || 0] || null, count: nodes.length };
  };
  const valueOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'password') return el.value ? '(hidden)' : '';
      if (type === 'checkbox' || type === 'radio') return undefined;
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'file') return undefined;
      return String(el.value || '').slice(0, 200);
    }
    if (tag === 'textarea') return String(el.value || '').slice(0, 200);
    if (tag === 'select') {
      const option = el.selectedOptions && el.selectedOptions[0];
      return option ? norm(option.textContent) : '';
    }
    if (el.isContentEditable) return ownText(el);
    return undefined;
  };
  const snapshot = (maxElements, maxText) => {
    for (const old of document.querySelectorAll('[data-bonnie-ref]')) old.removeAttribute('data-bonnie-ref');
    const elements = [];
    let ref = 0;
    for (const el of document.querySelectorAll(INTERACTIVE)) {
      if (elements.length >= maxElements) break;
      if (!isVisible(el)) continue;
      const role = roleOf(el);
      if (role === 'none' || role === 'generic' && !el.hasAttribute('onclick') && !el.hasAttribute('tabindex')) continue;
      ref += 1;
      el.setAttribute('data-bonnie-ref', String(ref));
      const entry = { ref, role, name: nameOf(el) };
      const value = valueOf(el);
      if (value !== undefined) entry.value = value;
      const tag = el.tagName.toLowerCase();
      if (tag === 'input') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') entry.checked = el.checked === true;
        if (type !== 'text') entry.inputType = type;
      }
      if (tag === 'select') entry.options = Array.from(el.options).slice(0, 30).map((option) => norm(option.textContent));
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') entry.disabled = true;
      if (tag === 'a') entry.href = String(el.getAttribute('href') || '').slice(0, 200);
      elements.push(entry);
    }
    const body = document.body;
    return {
      url: location.href,
      title: document.title,
      elements,
      text: norm(body ? body.innerText : '').slice(0, maxText),
    };
  };
  /** Proposes a locator that should survive a reload: test id, role and name, stable attributes. */
  const stableTarget = (el) => {
    const unique = (selector) => {
      try { return document.querySelectorAll(selector).length === 1; } catch (error) { return false; }
    };
    const quote = (value) => '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    for (const attribute of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
      const value = el.getAttribute(attribute);
      if (value && unique('[' + attribute + '=' + quote(value) + ']')) return { selector: '[' + attribute + '=' + quote(value) + ']' };
    }
    const role = roleOf(el);
    const name = nameOf(el);
    if (role !== 'generic' && role !== 'none' && name && allByRole(role, name, true).length === 1) {
      return { role, name, exact: true };
    }
    const tag = el.tagName.toLowerCase();
    const nameAttribute = el.getAttribute('name');
    if (nameAttribute && unique(tag + '[name=' + quote(nameAttribute) + ']')) return { selector: tag + '[name=' + quote(nameAttribute) + ']' };
    if (el.id && !/\d/.test(el.id) && unique('#' + CSS.escape(el.id))) return { selector: '#' + CSS.escape(el.id) };
    const classes = Array.from(el.classList).filter((item) => !/\d/.test(item)).slice(0, 3);
    if (classes.length) {
      const selector = tag + classes.map((item) => '.' + CSS.escape(item)).join('');
      if (unique(selector)) return { selector };
    }
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.tagName === node.tagName) index += 1;
      }
      parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + index + ')');
    }
    return { selector: parts.join(' > ') };
  };
  return { norm, isVisible, roleOf, nameOf, resolve, pick, snapshot, stableTarget };
})();
`;

/** Wraps `body` (statements that may `return`) in an IIFE with the page library in scope. */
export function withPageLib(body: string): string {
  return `(() => { ${PAGE_LIB}\n${body}\n})()`;
}
