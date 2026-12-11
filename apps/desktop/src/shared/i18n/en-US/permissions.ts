import type { Catalog } from '../message';

/** The prompt a site gets answered with when it asks for a permission. */
export const permissions = {
  'permissions.question': 'Allow “{host}” to {what}?',
  'permissions.allow': 'Allow',
  'permissions.deny': 'Don’t Allow',
  'permissions.remember': 'Remember my decision for this site',

  'permissions.what.camera': 'use your camera',
  'permissions.what.microphone': 'use your microphone',
  'permissions.what.geolocation': 'know your location',
  'permissions.what.notifications': 'show notifications',
  'permissions.what.clipboardRead': 'read the clipboard',
  'permissions.what.midi': 'use your MIDI devices',
  'permissions.what.displayCapture': 'share your screen',
  'permissions.what.openExternal': 'open another application',
} as const satisfies Catalog;
