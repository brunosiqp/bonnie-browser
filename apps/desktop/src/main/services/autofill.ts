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

/** The passwords a page may be served from: those of the user profile its window belongs to. */
export interface AutofillOwner {
  /** Id of the user profile. */
  userProfileId: string;
  store: BrowserStore;
  /** True in a private window, which reads saved passwords and never saves one. */
  isPrivate: boolean;
}

/**
 * Password autofill and save prompts. Credentials are released only to the top frame
 * whose origin matches the saved entry, in a window of a user profile and from the vault of
 * that user profile alone; private windows never save and agent sessions neither read nor
 * save. `ownerOf` is asked on every message and answers null for anything that is not a tab
 * of such a window.
 */
export function registerAutofill(ownerOf: (webContentsId: number) => AutofillOwner | null, log: (message: string) => void): void {
  // Both lists are kept per user profile: an answer given in one says nothing about another.
  const neverSave = new Set<string>();
  const asking = new Set<string>();

  ipcMain.handle('bonnie:autofill-query', async (event) => {
    const origin = frameOrigin(event.senderFrame);
    const owner = origin ? ownerOf(event.sender.id) : null;
    if (!origin || !owner) return null;
    const [entry] = owner.store.passwords.findForOrigin(origin);
    if (!entry) return null;
    const password = await owner.store.passwords.reveal(entry.id);
    return password ? { username: entry.username, password } : null;
  });

  ipcMain.on('bonnie:autofill-submit', (event, payload: unknown) => {
    const origin = frameOrigin(event.senderFrame);
    const input = payload as { username?: unknown; password?: unknown } | null;
    if (!origin || !input || typeof input.password !== 'string' || typeof input.username !== 'string') return;
    if (!input.password || input.password.length > 1024 || input.username.length > 512) return;
    const owner = ownerOf(event.sender.id);
    if (!owner || owner.isPrivate) return;
    const key = [owner.userProfileId, origin].join(' ');
    if (neverSave.has(key) || asking.has(key)) return;
    const { store } = owner;
    const { username, password } = input as { username: string; password: string };
    void (async () => {
      const existing = store.passwords.findForOrigin(origin).find((entry) => entry.username === username);
      if (existing && (await store.passwords.reveal(existing.id)) === password) return;
      asking.add(key);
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
        } else if (response === 2) neverSave.add(key);
      } finally {
        asking.delete(key);
      }
    })();
  });
}
