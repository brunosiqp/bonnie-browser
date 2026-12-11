import type { Catalog } from '../message';

/** User profiles: the card in Settings and what the registry of user profiles answers. */
export const userProfiles = {
  'userProfiles.title': 'User profiles',
  'userProfiles.note':
    'Each user profile keeps its own history, bookmarks, passwords, cookies, site permissions, downloads list, extensions and settings, and opens in its own windows. User profiles keep data apart; they do not protect it from someone using the same account on this computer.',
  'userProfiles.defaultName': 'Personal',
  'userProfiles.thisWindow': 'This window',
  'userProfiles.needsReview': 'Named by Bonnie. Rename it to make it yours.',
  'userProfiles.openWindow': 'Open Window',
  'userProfiles.rename': 'Rename',
  'userProfiles.save': 'Save',
  'userProfiles.cancel': 'Cancel',
  'userProfiles.displayName': 'Name',
  'userProfiles.username': 'Username',
  'userProfiles.usernameOptional': 'Username (optional)',
  'userProfiles.usernameHint': 'Letters, digits, dot, hyphen and underscore. Unique on this computer.',
  'userProfiles.add': 'Add User Profile',
  'userProfiles.created': 'Created {name}.',

  'userProfiles.error.displayNameRequired': 'Give the user profile a name.',
  'userProfiles.error.usernameRequired': 'Give the user profile a username.',
  'userProfiles.error.usernameInvalid': 'A username has up to 32 letters, digits, dots, hyphens and underscores.',
  'userProfiles.error.usernameTaken': 'Another user profile on this computer already has this username.',
  'userProfiles.error.notFound': 'User profile not found.',
} as const satisfies Catalog;
