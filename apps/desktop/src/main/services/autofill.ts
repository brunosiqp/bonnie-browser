import type { BrowserStore } from '@bonnie/browser-core';
import { BaseWindow, dialog, ipcMain, type WebFrameMain } from 'electron';
import { t } from '../../shared/i18n';

function frameOrigin(frame: WebFrameMain | null): string | null {
  if (!frame || frame.parent !== null) return null;
  try {
    const url = new URL(frame.url);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Password autofill and save prompts. Credentials are released only to the top frame
 * whose origin matches the saved entry, in a personal window; private windows never save
 * and agent sessions neither read nor save.
 */
export function registerAutofill(
  store: BrowserStore,
  isPrivate: (webContentsId: number) => boolean,
  /** True for anything that is not a tab of a personal window, such as an agent session. */
  isForeign: (webContentsId: number) => boolean,
  log: (message: string) => void,
): void {
  const neverSave = new Set<string>();
  const asking = new Set<string>();

  ipcMain.handle('bonnie:autofill-query', async (event) => {
    const origin = frameOrigin(event.senderFrame);
    if (!origin || isForeign(event.sender.id)) return null;
    const [entry] = store.passwords.findForOrigin(origin);
    if (!entry) return null;
    const password = await store.passwords.reveal(entry.id);
    return password ? { username: entry.username, password } : null;
  });

  ipcMain.on('bonnie:autofill-submit', (event, payload: unknown) => {
    const origin = frameOrigin(event.senderFrame);
    const input = payload as { username?: unknown; password?: unknown } | null;
    if (!origin || !input || typeof input.password !== 'string' || typeof input.username !== 'string') return;
    if (!input.password || input.password.length > 1024 || input.username.length > 512) return;
    if (isPrivate(event.sender.id) || isForeign(event.sender.id) || neverSave.has(origin) || asking.has(origin)) return;
    const { username, password } = input as { username: string; password: string };
    void (async () => {
      const existing = store.passwords.findForOrigin(origin).find((entry) => entry.username === username);
      if (existing && (await store.passwords.reveal(existing.id)) === password) return;
      asking.add(origin);
      try {
        const host = new URL(origin).host;
        const parent = BaseWindow.getFocusedWindow() ?? BaseWindow.getAllWindows()[0];
        const box = {
          type: 'question' as const,
          buttons: [t(existing ? 'passwords.prompt.update' : 'passwords.prompt.save'), t('passwords.prompt.notNow'), t('passwords.prompt.never')],
          defaultId: 0,
          cancelId: 1,
          message: t(existing ? 'passwords.prompt.updateQuestion' : 'passwords.prompt.saveQuestion', { host }),
          detail: username ? t('passwords.prompt.account', { username }) : t('passwords.prompt.encrypted'),
        };
        const { response } = await (parent ? dialog.showMessageBox(parent, box) : dialog.showMessageBox(box));
        if (response === 0) {
          if (existing) await store.passwords.remove(existing.id);
          await store.passwords.save({ origin, username, password });
          // The log never names the site a password belongs to.
          log(existing ? 'saved password updated' : 'password saved');
        } else if (response === 2) neverSave.add(origin);
      } finally {
        asking.delete(origin);
      }
    })();
  });
}