import { URL_SCHEMES, type DefaultBrowser, type DefaultBrowserHost } from './types';

export const PROG_ID = 'BonnieHTML';
export const CLIENT_NAME = 'Bonnie';
const FILE_TYPES = ['.htm', '.html', '.shtml', '.xht', '.xhtml', '.pdf', '.svg', '.webp', '.mhtml'];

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

async function reg(host: DefaultBrowserHost, args: string[]): Promise<void> {
  await host.run('reg.exe', args);
}

export const defaultBrowser: DefaultBrowser = {
  async register(host, exe) {
    try {
      for (const entry of registryEntries(exe)) {
        const target = entry.name === undefined ? ['/ve'] : ['/v', entry.name];
        await reg(host, ['add', entry.key, ...target, '/t', 'REG_SZ', '/d', entry.value, '/f']);
      }
      return 'registered';
    } catch {
      return 'failed';
    }
  },

  async unregister(host) {
    for (const key of registryKeysToRemove()) await reg(host, ['delete', key, '/f']).catch(() => undefined);
    await reg(host, ['delete', 'HKCU\\Software\\RegisteredApplications', '/v', CLIENT_NAME, '/f']).catch(() => undefined);
  },

  isDefault: (host) => URL_SCHEMES.every((scheme) => host.isDefaultProtocolClient(scheme)),

  /**
   * Windows does not let an application set itself as the default browser; the supported
   * path is to open the Default apps page focused on this application.
   */
  async requestDefault(host, exe) {
    await this.register(host, exe);
    await host.openExternal(`ms-settings:defaultapps?registeredAppUser=${encodeURIComponent(CLIENT_NAME)}`);
    return 'settings-opened';
  },
};
