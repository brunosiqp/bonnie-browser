/** Every text of the interface in pt-BR. The compiler holds it to the keys of en-US. */
import type { enUS } from '../en-US';
import type { SameKeys } from '../message';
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
import { profiles } from './profiles';
import { settings } from './settings';
import { shortcuts } from './shortcuts';
import { updates } from './updates';

export const areas = { about, bookmarks, chrome, dashboard, diagnostics, downloads, errors, extensions, history, menus, newtab, passwords, permissions, profiles, settings, shortcuts, updates };

export const ptBR = {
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
  ...profiles,
  ...settings,
  ...shortcuts,
  ...updates,
} satisfies SameKeys<typeof enUS>;
