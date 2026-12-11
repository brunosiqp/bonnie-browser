import type { Catalog } from '../message';

/** The start page. */
export const newtab = {
  'newtab.title': 'Start Page',
  'newtab.private.heading': 'Private Browsing',
  'newtab.private.text': 'History, cookies and site data from this window are discarded when you close it. Downloads and bookmarks are kept.',
  'newtab.favorites': 'Favorites',
  'newtab.frequent': 'Frequently Visited',
  'newtab.privacy': 'Privacy Report',
  'newtab.readingList': 'Reading List',

  'newtab.privacy.summary': 'In the last {days} days, Bonnie prevented {trackers} from profiling you across {sites}.',
  'newtab.privacy.trackers': { one: '{number} tracker', other: '{number} trackers' },
  'newtab.privacy.sites': { one: '{number} site', other: '{number} sites' },
  'newtab.privacy.top': 'Most contacted: {domains}.',
  'newtab.privacy.off': 'Tracker blocking is turned off. Turn it on in Settings to see what gets blocked.',

  'newtab.welcome': 'Welcome to Bonnie',
  'newtab.welcome.text': 'Sites you bookmark and visit often will appear here.',
  'newtab.welcome.import': 'Import from another browser',
  'newtab.welcome.default': 'Make Bonnie your default',

  'newtab.customize': 'Customize start page',
  'newtab.background': 'Background',
  'newtab.background.named': '{name} background',
  'newtab.wallpaper.none': 'None',
  'newtab.wallpaper.aurora': 'Aurora',
  'newtab.wallpaper.dune': 'Dune',
  'newtab.wallpaper.tide': 'Tide',
  'newtab.wallpaper.ember': 'Ember',
} as const satisfies Catalog;
