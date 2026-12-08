import { contextBridge, ipcRenderer } from 'electron';
import type { BonnieUiApi, UiCommand, UiEvent } from '../shared/types';

const api: BonnieUiApi = {
  cmd: (command: UiCommand) => ipcRenderer.invoke('bonnie:cmd', command),
  onEvent: (listener) => {
    const handler = (_event: unknown, payload: UiEvent): void => listener(payload);
    ipcRenderer.on('bonnie:event', handler);
    return () => ipcRenderer.removeListener('bonnie:event', handler);
  },
};

contextBridge.exposeInMainWorld('bonnie', api);