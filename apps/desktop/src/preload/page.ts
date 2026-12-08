import { contextBridge, ipcRenderer } from 'electron';

// Only internal pages (bonnie://) receive the privileged bridge. The main process
// re-validates the sender URL on every call, so this check is a convenience, not the boundary.
if (location.protocol === 'bonnie:') {
  contextBridge.exposeInMainWorld('bonniePage', {
    call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('bonnie:page', method, args),
    on: (listener: (event: unknown) => void) => {
      const handler = (_event: unknown, payload: unknown): void => listener(payload);
      ipcRenderer.on('bonnie:page-event', handler);
      return () => ipcRenderer.removeListener('bonnie:page-event', handler);
    },
  });
}