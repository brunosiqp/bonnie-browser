import { contextBridge, ipcRenderer } from 'electron';

// Only internal pages (bonnie://) receive the privileged bridge. The main process
// re-validates the sender URL on every call, so this check is a convenience, not the boundary.
if (location.protocol === 'bonnie:') {
  // Asked once, before the page draws its first text; a later change arrives as a page event.
  // The page checks the value it gets: a sandboxed preload script is one file and takes no
  // code from the rest of the app.
  const locale: unknown = ipcRenderer.sendSync('bonnie:locale');
  contextBridge.exposeInMainWorld('bonniePage', {
    locale,
    call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('bonnie:page', method, args),
    on: (listener: (event: unknown) => void) => {
      const handler = (_event: unknown, payload: unknown): void => listener(payload);
      ipcRenderer.on('bonnie:page-event', handler);
      return () => ipcRenderer.removeListener('bonnie:page-event', handler);
    },
  });
} else if ((location.protocol === 'https:' || location.protocol === 'http:') && window.top === window) {
  installPasswordAutofill();
}

/**
 * Password autofill for the top frame. This script runs in an isolated world: the page
 * cannot observe the IPC channel, and the main process only returns credentials saved
 * for the exact origin of the frame that asked.
 */
function installPasswordAutofill(): void {
  const setValue = (input: HTMLInputElement, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const usernameFor = (password: HTMLInputElement): HTMLInputElement | null => {
    const scope: ParentNode = password.form ?? document;
    const candidates = [...scope.querySelectorAll<HTMLInputElement>('input')].filter(
      (el) => ['text', 'email', 'tel', ''].includes(el.type) && el.offsetParent !== null && !el.readOnly,
    );
    const before = candidates.filter((el) => el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before[before.length - 1] ?? candidates[0] ?? null;
  };

  let filled = false;
  const tryFill = async (): Promise<void> => {
    if (filled) return;
    const password = document.querySelector<HTMLInputElement>('input[type="password"]:not([autocomplete="new-password"])');
    if (!password || password.value) return;
    filled = true;
    const credential = (await ipcRenderer.invoke('bonnie:autofill-query')) as { username: string; password: string } | null;
    if (!credential) return;
    const username = usernameFor(password);
    if (username && !username.value) setValue(username, credential.username);
    setValue(password, credential.password);
  };

  const capture = (): void => {
    const password = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')].find((el) => el.value);
    if (!password) return;
    const username = usernameFor(password)?.value ?? '';
    ipcRenderer.send('bonnie:autofill-submit', { username, password: password.value });
  };

  window.addEventListener('DOMContentLoaded', () => {
    void tryFill();
    new MutationObserver(() => void tryFill()).observe(document.documentElement, { childList: true, subtree: true });
  });
  window.addEventListener('submit', capture, true);
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Enter' && (event.target as HTMLElement | null)?.tagName === 'INPUT') capture();
    },
    true,
  );
  window.addEventListener(
    'click',
    (event) => {
      const target = (event.target as HTMLElement | null)?.closest('button, input[type="submit"], [role="button"]');
      if (target) capture();
    },
    true,
  );
}