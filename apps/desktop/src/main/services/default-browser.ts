import { app, shell } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const PROG_ID = 'BonnieHTML';
export const CLIENT_NAME = 'Bonnie';
const FILE_TYPES = ['.htm', '.html', '.shtml', '.xht', '.xhtml', '.pdf', '.svg', '.webp', '.mhtml'];
const URL_SCHEMES = ['http', 'https'];

export interface RegistryEntry {
  key: string;
  name?: string;
  value: string;
}

/**
 * Registry entries (per-user, no elevation) that make Windows list Bonnie under
 * Settings → Apps → Default apps. Exported as data so the installer and the tests share it.
 */
export function registryEntries(exe: string): RegistryEntry[] {
  // The double dash keeps a crafted address from being read as a switch.
  const command = `"${exe}" -- "%1"`;
  const icon = `${exe},0`;
  const client = `HKCU\\Software\\Clients\\StartMenuInternet\\${CLIENT_NAME}`;
  const caps = `${client}\\Capabilities`;
  const klass = `HKCU\\Software\\Classes\\${PROG_ID}`;
  return [
    { key: client, value: 'Bonnie Browser' },
    { key: `${client}\\DefaultIcon`, value: icon },
    { key: `${client}\\shell\\open\\command`, value: `"${exe}"` },
    { key: caps, name: 'ApplicationName', value: 'Bonnie Browser' },
    { key: caps, name: 'ApplicationDescription', value: 'A desktop browser for people and for their agents.' },
    { key: caps, name: 'ApplicationIcon', value: icon },
    { key: `${caps}\\StartMenu`, name: 'StartMenuInternet', value: CLIENT_NAME },
    ...FILE_TYPES.map((ext) => ({ key: `${caps}\\FileAssociations`, name: ext, value: PROG_ID })),
    ...URL_SCHEMES.map((scheme) => ({ key: `${caps}\\URLAssociations`, name: scheme, value: PROG_ID })),
    { key: 'HKCU\\Software\\RegisteredApplications', name: CLIENT_NAME, value: `Software\\Clients\\StartMenuInternet\\${CLIENT_NAME}\\Capabilities` },
    { key: klass, value: 'Bonnie HTML Document' },
    { key: klass, name: 'AppUserModelId', value: 'io.github.brunosiqp.bonnie' },
    { key: `${klass}\\Application`, name: 'ApplicationName', value: 'Bonnie Browser' },
    { key: `${klass}\\Application`, name: 'ApplicationIcon', value: icon },
    { key: `${klass}\\Application`, name: 'AppUserModelId', value: 'io.github.brunosiqp.bonnie' },
    { key: `${klass}\\DefaultIcon`, value: icon },
    { key: `${klass}\\shell\\open\\command`, value: command },
    ...FILE_TYPES.map((ext) => ({ key: `HKCU\\Software\\Classes\\${ext}\\OpenWithProgids`, name: PROG_ID, value: '' })),
  ];
}

/** Keys removed on uninstall. */
export function registryKeysToRemove(): string[] {
  return [`HKCU\\Software\\Clients\\StartMenuInternet\\${CLIENT_NAME}`, `HKCU\\Software\\Classes\\${PROG_ID}`];
}

async function reg(args: string[]): Promise<void> {
  await run('reg.exe', args, { windowsHide: true });
}

/** Writes the registration for the running executable. Safe to call on every start. */
export async function registerAsBrowser(exe = process.execPath): Promise<boolean> {
  if (process.platform !== 'win32') {
    for (const scheme of URL_SCHEMES) app.setAsDefaultProtocolClient(scheme);
    return true;
  }
  try {
    for (const entry of registryEntries(exe)) {
      const target = entry.name === undefined ? ['/ve'] : ['/v', entry.name];
      await reg(['add', entry.key, ...target, '/t', 'REG_SZ', '/d', entry.value, '/f']);
    }
    return true;
  } catch {
    return false;
  }
}

export async function unregisterAsBrowser(): Promise<void> {
  if (process.platform !== 'win32') return;
  for (const key of registryKeysToRemove()) await reg(['delete', key, '/f']).catch(() => undefined);
  await reg(['delete', 'HKCU\\Software\\RegisteredApplications', '/v', CLIENT_NAME, '/f']).catch(() => undefined);
}

export function isDefaultBrowser(): boolean {
  return URL_SCHEMES.every((scheme) => app.isDefaultProtocolClient(scheme));
}

/**
 * Windows does not let an application set itself as the default browser; the supported
 * path is to open the Default apps page focused on this application.
 */
export async function openDefaultAppsSettings(): Promise<void> {
  if (process.platform === 'win32') {
    await registerAsBrowser();
    await shell.openExternal(`ms-settings:defaultapps?registeredAppUser=${encodeURIComponent(CLIENT_NAME)}`);
  } else if (process.platform === 'darwin') {
    for (const scheme of URL_SCHEMES) app.setAsDefaultProtocolClient(scheme);
  } else {
    await run('xdg-settings', ['set', 'default-web-browser', 'bonnie.desktop']).catch(() => undefined);
  }
}
