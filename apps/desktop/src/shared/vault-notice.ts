/** What the person is told about the state of the password vault. */

export interface VaultStatus {
  /** Set when the vault had to be restored from the backup key or started over. */
  recovery: 'backup' | 'reset' | null;
  /** True while the vault key is stored without operating system protection. */
  unprotected: boolean;
}

/** One line for the vault status shown on the Passwords page, or null when all is well. */
export function vaultStatusMessage(status: VaultStatus): string | null {
  if (status.recovery === 'reset') {
    return 'The password vault could not be opened and was started over. The previous files were kept next to it for inspection.';
  }
  if (status.unprotected) {
    return 'The password vault key is stored without operating system protection on this device, because no encryption service is available.';
  }
  return null;
}

/**
 * The notice shown once in a window. A reset is announced in the run in which it happened; the
 * unprotected state is announced once and again only after protection was restored and lost.
 */
export function vaultNotice(status: VaultStatus, alreadyToldUnprotected: boolean): string | null {
  if (status.recovery === 'reset') return 'The password vault could not be opened and was reset. See Passwords for details.';
  if (status.unprotected && !alreadyToldUnprotected) return 'Saved passwords are not protected by the operating system on this device. See Passwords for details.';
  return null;
}
