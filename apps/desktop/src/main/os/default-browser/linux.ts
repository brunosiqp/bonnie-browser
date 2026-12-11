import { URL_SCHEMES, type DefaultBrowser } from './types';

/** Name of the desktop entry the Linux packages install; it is what the system knows the browser by. */
export const DESKTOP_FILE_ID = 'io.github.brunosiqp.Bonnie.desktop';

export const defaultBrowser: DefaultBrowser = {
  /**
   * The desktop entry installed with the package declares the address schemes and file types.
   * Nothing is written at run time, and a start never changes what the person has chosen.
   */
  register: async () => 'not-needed',

  unregister: async () => undefined,

  isDefault: (host) => URL_SCHEMES.every((scheme) => host.isDefaultProtocolClient(scheme)),

  async requestDefault(host) {
    try {
      await host.run('xdg-settings', ['set', 'default-web-browser', DESKTOP_FILE_ID]);
      return 'set';
    } catch {
      return 'failed';
    }
  },
};
