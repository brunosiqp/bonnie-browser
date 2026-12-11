/** What the person is told about the state of the password vault. */
import { getLocale, translate, type Locale } from './i18n';

export interface VaultStatus {
  /** Set when the vault had to be restored from the backup key or started over. */
  recovery: 'backup' | 'reset' | null;
  /** True while the vault key is stored without operating system protection. */
  unprotected: boolean;
}

/**
 * One line for the vault status shown on the Passwords page, or null when all is well. The
 * log asks for it in en-US.
 */
export function vaultStatusMessage(status: VaultStatus, locale: Locale = getLocale()): string | null {
  if (status.recovery === 'reset') return translate(locale, 'passwords.vault.reset');
  if (status.unprotected) return translate(locale, 'passwords.vault.unprotected');
  return null;
}

/**
 * The notice shown once in a window. A reset is announced in the run in which it happened; the
 * unprotected state is announced once and again only after protection was restored and lost.
 */
export function vaultNotice(status: VaultStatus, alreadyToldUnprotected: boolean): string | null {
  if (status.recovery === 'reset') return translate(getLocale(), 'passwords.vault.resetNotice');
  if (status.unprotected && !alreadyToldUnprotected) return translate(getLocale(), 'passwords.vault.unprotectedNotice');
  return null;
}
