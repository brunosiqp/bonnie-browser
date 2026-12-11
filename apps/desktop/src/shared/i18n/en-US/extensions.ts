import type { Catalog } from '../message';

/** Extensions: the page and what the person is told about a refused package. */
export const extensions = {
  'extensions.title': 'Extensions',
  'extensions.loadUnpacked': 'Load Unpacked…',
  'extensions.loadUnpacked.dialogTitle': 'Load Unpacked Extension',
  'extensions.store.heading': 'Install from the Chrome Web Store',
  'extensions.store.note': 'Paste the store page address or the extension ID. Extensions that rely on browser APIs Bonnie does not provide may not work.',
  'extensions.install': 'Install',
  'extensions.installing': 'Installing…',
  'extensions.installed': 'Installed {name}.',
  'extensions.empty': 'No extensions installed.',
  'extensions.remove': 'Remove',

  'extensions.error.input': 'Enter a Chrome Web Store address or a 32-letter extension ID.',
  'extensions.error.tooLarge': 'The extension package is too large. The extension was not installed.',
  'extensions.error.emptyResponse': 'The store returned an empty response for this extension.',
  'extensions.error.storeStatus': 'The store returned {status} for this extension.',
  'extensions.error.idMismatch': 'The package does not belong to the requested extension. The extension was not installed.',
  'extensions.error.publisher': 'The package is not signed by the Chrome Web Store. The extension was not installed.',
  'extensions.error.signature': 'The package signature is not valid. The extension was not installed.',
  'extensions.error.contents': 'The package contents are not valid. The extension was not installed.',
  'extensions.error.noManifest': 'The folder does not contain a manifest.json file.',
} as const satisfies Catalog;
