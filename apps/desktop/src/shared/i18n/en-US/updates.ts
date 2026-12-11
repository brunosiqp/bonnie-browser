import type { Catalog } from '../message';

/** Updates: the row in Settings, the answers of a check and the notice of a new version. */
export const updates = {
  'updates.label': 'Updates',
  'updates.version': 'Version {version}',
  'updates.download': 'Download {version}',
  'updates.restart': 'Restart to Update',
  'updates.check': 'Check for Updates',

  'updates.state.checking': 'checking',
  'updates.state.available': 'available',
  'updates.state.downloading': 'downloading',
  'updates.state.ready': 'ready',
  'updates.state.upToDate': 'up to date',
  'updates.state.error': 'error',
  'updates.state.unsupported': 'not available',

  'updates.unsupported': 'Updates are delivered through the installed version.',
  'updates.unavailable': 'Updates are not available in this build.',
  'updates.restartToFinish': 'Restart Bonnie to finish updating.',
  'updates.upToDate': 'Bonnie is up to date.',
  'updates.downloading': 'Version {version} is being downloaded and will be installed when you quit.',
  'updates.portableAvailable': 'Version {version} is available. The portable build does not update itself: download the new file.',
  'updates.checkFailed': 'Could not check for updates: {reason}',
  'updates.toast.available': 'Bonnie {version} is available. Open Settings to download it.',
} as const satisfies Catalog;
