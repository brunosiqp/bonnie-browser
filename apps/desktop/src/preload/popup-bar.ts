import { contextBridge, ipcRenderer } from 'electron';
import type { PopupBarState } from '../shared/popup';

// The address strip of a popup window only receives: there is no channel back to the main process.
let last: PopupBarState | null = null;
const listeners = new Set<(state: PopupBarState) => void>();

ipcRenderer.on('bonnie:popup-bar', (_event, state: PopupBarState) => {
  last = state;
  for (const listener of listeners) listener(state);
});

contextBridge.exposeInMainWorld('bonniePopupBar', {
  onState: (listener: (state: PopupBarState) => void) => {
    listeners.add(listener);
    if (last) listener(last);
    return () => listeners.delete(listener);
  },
});
