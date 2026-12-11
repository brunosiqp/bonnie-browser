import { contextBridge, ipcRenderer } from 'electron';
import type { Locale } from '../shared/i18n/locale';
import type { BonnieUiApi, UiCommand, UiEvent } from '../shared/types';

const api: BonnieUiApi = {
  cmd: (command: UiCommand) => ipcRenderer.invoke('bonnie:cmd', command),
  onEvent: (listener) => {
    const handler = (_event: unknown, payload: UiEvent): void => listener(payload);
    ipcRenderer.on('bonnie:event', handler);
    return () => ipcRenderer.removeListener('bonnie:event', handler);
  },
  // Asked once, before the chrome draws its first text. The chrome checks the value it gets:
  // a sandboxed preload script is one file and takes no code from the rest of the app.
  locale: ipcRenderer.sendSync('bonnie:locale') as Locale,
};

contextBridge.exposeInMainWorld('bonnie', api);
