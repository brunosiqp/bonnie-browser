import type { Catalog } from '../message';

/** Pages shown in place of a page: a failed load and the warning before an insecure site. */
export const errors = {
  'errors.load.tabTitle': 'Page failed to load',
  'errors.load.heading': 'Bonnie can’t open the page',
  'errors.load.site': '{host} could not be loaded ({error}).',
  'errors.load.page': 'The page could not be loaded ({error}).',
  'errors.load.retry': 'Try Again',

  'errors.insecure.heading': 'This connection is not secure',
  'errors.insecure.lead': '{host} does not support HTTPS. Information you send could be read or changed by others on the network.',
  'errors.insecure.back': 'Go Back',
  'errors.insecure.continue': 'Continue to Site',

  'errors.platformNotRunning': 'The agent platform is not running',
} as const satisfies Catalog;
