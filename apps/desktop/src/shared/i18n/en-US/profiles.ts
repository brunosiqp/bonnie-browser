import type { Catalog } from '../message';

/** Profiles: the card in Settings and what the profile registry answers. */
export const profiles = {
  'profiles.title': 'Profiles',
  'profiles.note': 'Each profile keeps its own history, bookmarks, passwords, cookies and extensions, and opens in its own windows.',
  'profiles.defaultName': 'Personal',
  'profiles.thisWindow': 'This window',
  'profiles.open': 'Open',
  'profiles.remove': 'Remove',
  'profiles.remove.confirm': 'Remove the profile “{name}” and everything stored in it? This cannot be undone.',
  'profiles.namePlaceholder': 'New profile name',
  'profiles.add': 'Add Profile',
  'profiles.created': 'Created {name}.',

  'profiles.error.nameRequired': 'Give the profile a name.',
  'profiles.error.nameTaken': 'A profile with this name already exists.',
  'profiles.error.notFound': 'Profile not found.',
  'profiles.error.firstProfile': 'The first profile cannot be removed.',
  'profiles.error.current': 'Switch to another profile before removing this one.',
  'profiles.error.running': 'Close the windows of this profile first.',
} as const satisfies Catalog;
