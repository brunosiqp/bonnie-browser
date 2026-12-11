import { app, shell } from 'electron';
import { hostOs } from '../os';
import type { DefaultBrowserHost, DefaultRequestResult } from '../os/default-browser/types';
import { runSystemProgram } from './system-exec';

export { CLIENT_NAME, PROG_ID, registryEntries, registryKeysToRemove, type RegistryEntry } from '../os/default-browser/win32';

/** The application as the layer of the operating system sees it. */
const host: DefaultBrowserHost = {
  run: (program, args) => runSystemProgram(program, args),
  isDefaultProtocolClient: (scheme) => app.isDefaultProtocolClient(scheme),
  openExternal: (url) => shell.openExternal(url),
};

/** Makes the system list the running executable as a browser. Safe to call on every start. */
export async function registerAsBrowser(exe = process.execPath): Promise<boolean> {
  const result = await hostOs.defaultBrowser.register(host, exe);
  return result === 'registered' || result === 'not-needed';
}

export async function unregisterAsBrowser(): Promise<void> {
  await hostOs.defaultBrowser.unregister(host);
}

export function isDefaultBrowser(): boolean {
  return hostOs.defaultBrowser.isDefault(host);
}

/**
 * Asks the system to make Bonnie the default browser. Where an application may not do that
 * itself, the settings page of the system is opened on this application instead.
 */
export function openDefaultAppsSettings(): Promise<DefaultRequestResult> {
  return hostOs.defaultBrowser.requestDefault(host, process.execPath);
}
