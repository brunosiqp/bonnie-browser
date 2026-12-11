import type { Catalog } from '../message';

/** Passwords: the page, the state of the vault and the prompt to save a password. */
export const passwords = {
  'passwords.title': 'Passwords',
  'passwords.importCsv': 'Import CSV…',
  'passwords.imported': { one: 'Imported {count} password.', other: 'Imported {count} passwords.' },
  'passwords.note':
    'Passwords are encrypted on this device with a key protected by your Windows account. To bring passwords from another browser, export them to a CSV file there and import the file here.',
  'passwords.empty': 'Saved passwords will appear here.',
  'passwords.show': 'Show password',
  'passwords.delete': 'Delete password',
  'passwords.import.dialogTitle': 'Import Passwords',

  'passwords.vault.reset': 'The password vault could not be opened and was started over. The previous files were kept next to it for inspection.',
  'passwords.vault.unprotected': 'The password vault key is stored without operating system protection on this device, because no encryption service is available.',
  'passwords.vault.resetNotice': 'The password vault could not be opened and was reset. See Passwords for details.',
  'passwords.vault.unprotectedNotice': 'Saved passwords are not protected by the operating system on this device. See Passwords for details.',

  'passwords.prompt.save': 'Save Password',
  'passwords.prompt.update': 'Update Password',
  'passwords.prompt.notNow': 'Not Now',
  'passwords.prompt.never': 'Never for This Site',
  'passwords.prompt.saveQuestion': 'Save this password for “{host}”?',
  'passwords.prompt.updateQuestion': 'Update the saved password for “{host}”?',
  'passwords.prompt.account': 'Account: {username}',
  'passwords.prompt.encrypted': 'The password will be encrypted on this device.',
} as const satisfies Catalog;
