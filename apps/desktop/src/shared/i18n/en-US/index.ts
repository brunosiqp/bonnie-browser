/** Every text of the interface in en-US, the source of the keys. One file per area. */
import { about } from './about';
import { bookmarks } from './bookmarks';
import { chrome } from './chrome';
import { dashboard } from './dashboard';
import { diagnostics } from './diagnostics';
import { downloads } from './downloads';
import { errors } from './errors';
import { extensions } from './extensions';
import { history } from './history';
import { menus } from './menus';
import { newtab } from './newtab';
import { passwords } from './passwords';
import { permissions } from './permissions';
import { settings } from './settings';
import { shortcuts } from './shortcuts';
import { updates } from './updates';
import { userProfiles } from './user-profiles';

/** The areas by name; a key always starts with the name of its area. */
export const areas = { about, bookmarks, chrome, dashboard, diagnostics, downloads, errors, extensions, history, menus, newtab, passwords, permissions, settings, shortcuts, updates, userProfiles };

export const enUS = {
  ...about,
  ...bookmarks,
  ...chrome,
  ...dashboard,
  ...diagnostics,
  ...downloads,
  ...errors,
  ...extensions,
  ...history,
  ...menus,
  ...newtab,
  ...passwords,
  ...permissions,
  ...settings,
  ...shortcuts,
  ...updates,
  ...userProfiles,
};
