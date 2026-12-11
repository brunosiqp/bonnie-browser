import type { SystemProgram } from '../paths/types';

/** Address schemes a browser answers for. */
export const URL_SCHEMES = ['http', 'https'] as const;

/** What the default browser code needs from the application; replaced in tests. */
export interface DefaultBrowserHost {
  /** Runs a system helper to completion. */
  run(program: SystemProgram, args: string[]): Promise<{ stdout: string; stderr: string }>;
  /** Whether the system starts this application for addresses of the scheme. */
  isDefaultProtocolClient(scheme: string): boolean;
  /** Opens an address with the application the system has for it. */
  openExternal(url: string): Promise<void>;
}

/**
 * - `registered`: the system now lists the application as a browser.
 * - `not-needed`: the installed package already did that; nothing is written at run time.
 * - `failed`: the registration could not be written.
 * - `unsupported`: this system has no layer for it.
 */
export type RegistrationResult = 'registered' | 'not-needed' | 'failed' | 'unsupported';

/**
 * - `settings-opened`: the system only lets the person choose; its settings page was opened.
 * - `set`: the application is now the default browser.
 * - `failed`: the system refused or its helper is missing.
 * - `unsupported`: this system has no layer for it.
 */
export type DefaultRequestResult = 'settings-opened' | 'set' | 'failed' | 'unsupported';

export interface DefaultBrowser {
  /** Makes the system list the application as a browser. Safe to call on every start. */
  register(host: DefaultBrowserHost, exe: string): Promise<RegistrationResult>;
  /** Removes what `register` wrote. */
  unregister(host: DefaultBrowserHost): Promise<void>;
  isDefault(host: DefaultBrowserHost): boolean;
  /** Asks the system to make the application the default browser, by whatever path it supports. */
  requestDefault(host: DefaultBrowserHost, exe: string): Promise<DefaultRequestResult>;
}
