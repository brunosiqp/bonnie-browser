import { describe, expect, it } from 'vitest';
import { DEBUGGING_SWITCHES, debuggingSwitchesRefused } from '../shared/debugging';
import { isPathInside } from './services/paths';

const DEFAULT_DATA = 'C:\\Users\\Me\\AppData\\Roaming\\Bonnie';
const located = (directory: string | undefined) => ({
  explicit: Boolean(directory),
  insideDefault: directory ? isPathInside(directory, DEFAULT_DATA, 'win32') : false,
});

describe('debugging switches', () => {
  it('are refused on an installed build with the profile of the user', () => {
    expect(debuggingSwitchesRefused(true, located(undefined))).toBe(true);
  });

  it('are refused when the explicit directory is the default data directory or inside it', () => {
    for (const directory of [
      DEFAULT_DATA,
      `${DEFAULT_DATA}\\`,
      DEFAULT_DATA.toUpperCase(),
      DEFAULT_DATA.toLowerCase(),
      `${DEFAULT_DATA}\\Profiles\\work-1a2b3c`,
      `${DEFAULT_DATA}\\Profiles\\..\\Profiles\\work-1a2b3c`,
      'C:\\Users\\Me\\AppData\\Roaming\\Other\\..\\Bonnie',
      'C:/Users/Me/AppData/Roaming/Bonnie/Profiles/x',
    ]) {
      expect(debuggingSwitchesRefused(true, located(directory)), directory).toBe(true);
    }
  });

  it('are kept on an explicit directory outside the default data directory and in development', () => {
    for (const directory of ['C:\\Users\\Me\\AppData\\Local\\Temp\\bonnie-e2e-x1', 'D:\\profiles\\test', `${DEFAULT_DATA}-test`, 'C:\\Users\\Me\\AppData\\Roaming']) {
      expect(debuggingSwitchesRefused(true, located(directory)), directory).toBe(false);
    }
    expect(debuggingSwitchesRefused(false, located(undefined))).toBe(false);
    expect(debuggingSwitchesRefused(false, located(DEFAULT_DATA))).toBe(false);
  });

  it('cover the port, the pipe and the inspector', () => {
    for (const name of ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk']) {
      expect(DEBUGGING_SWITCHES).toContain(name);
    }
  });
});
