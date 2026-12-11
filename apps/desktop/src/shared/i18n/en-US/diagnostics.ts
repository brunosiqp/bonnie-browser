import type { Catalog } from '../message';

/** The Diagnostics page. */
export const diagnostics = {
  'diagnostics.title': 'Diagnostics',
  'diagnostics.openLogs': 'Open Log Folder',
  'diagnostics.memory': 'Memory',
  'diagnostics.processes': 'Processes',
  'diagnostics.tabs': 'Tabs',
  'diagnostics.agentSessions': 'Agent sessions',
  'diagnostics.uptime': 'Uptime',
  'diagnostics.column.type': 'Type',
  'diagnostics.column.name': 'Name',
  'diagnostics.column.memory': 'Memory',
  'diagnostics.column.cpu': 'CPU',
  'diagnostics.platform': 'Agent platform',
  'diagnostics.platform.listening': 'Listening on {url} (loopback only).',
  'diagnostics.platform.stopped': 'Not running.',
  'diagnostics.log': 'Recent log',
  'diagnostics.log.empty': 'No entries.',
} as const satisfies Catalog;
