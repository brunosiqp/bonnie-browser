import { app, protocol } from 'electron';
import { isAbsolute, join } from 'node:path';
import { DEBUGGING_SWITCHES, debuggingSwitchesRefused } from '../shared/debugging';
import { INTERNAL_SCHEME } from '../shared/types';
import { startAgentPlatform } from './services/agent-platform';
import { canonicalPath, isPathInside } from './services/paths';
import { selectProfileFromArgv } from './services/profiles';
import { AppContext } from './context';
import { applyChromiumLanguage, followLanguageSetting, storedLanguage } from './locale';
import { profileLocation } from './profile-location';

const customUserData = process.env['BONNIE_USER_DATA'];
// Read before it is overridden: the data directory an installed build uses on its own.
const defaultUserData = app.isPackaged ? app.getPath('userData') : null;
if (customUserData) app.setPath('userData', customUserData);
else if (!app.isPackaged) app.setPath('userData', join(app.getPath('appData'), 'Bonnie Browser Dev'));

// An installed build on the profile of the user never opens a debugging endpoint: any
// local program could connect to it and read every page and cookie. The switches are
// honoured only on a profile directory given explicitly that lies outside the data directory
// of the user (secondary profiles live inside it), which is how tests drive the app.
profileLocation.explicit = Boolean(customUserData);
profileLocation.insideDefault = Boolean(
  customUserData &&
    defaultUserData &&
    (isPathInside(customUserData, defaultUserData) || isPathInside(canonicalPath(customUserData), canonicalPath(defaultUserData))),
);
if (debuggingSwitchesRefused(app.isPackaged, profileLocation)) {
  for (const name of DEBUGGING_SWITCHES) app.commandLine.removeSwitch(name);
}

// Tests that run on a throwaway profile also keep their downloads out of the folder of the person.
const customDownloads = process.env['BONNIE_DOWNLOADS_DIR'];
if (customDownloads && customUserData && !profileLocation.insideDefault && isAbsolute(customDownloads)) app.setPath('downloads', customDownloads);

selectProfileFromArgv(process.argv);

// Chromium takes its own language at start; the interface follows the setting at any time.
applyChromiumLanguage();

app.setName('Bonnie');
app.setAppUserModelId('io.github.brunosiqp.bonnie');

protocol.registerSchemesAsPrivileged([
  {
    scheme: INTERNAL_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true },
  },
]);

/** Extracts URLs and local files passed on the command line (default-browser launches). */
function urlsFromArgv(argv: string[]): string[] {
  return argv
    .slice(1)
    .filter((arg) => !arg.startsWith('-'))
    .filter((arg) => /^(https?:|file:)/i.test(arg) || /\.(html?|pdf|xhtml|svg)$/i.test(arg))
    .map((arg) => (/^[a-z]+:/i.test(arg) && !/^[a-z]:[\\/]/i.test(arg) ? arg : `file:///${arg.replace(/\\/g, '/')}`));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let context: AppContext | null = null;
  app.on('second-instance', (_event, argv) => {
    const urls = urlsFromArgv(argv);
    if (!context) return;
    if (urls.length > 0) context.openUrls(urls);
    else context.openWindow({});
  });
  app.on('web-contents-created', (_event, contents) => {
    // Defence in depth: no page may attach a <webview> or open arbitrary native windows.
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
  void app.whenReady().then(async () => {
    // Texts are asked for while the app is put together, so the language is known first: from
    // the stored setting, then from the settings of the running app.
    const stored = storedLanguage(app.getPath('userData'));
    const languageNote = followLanguageSetting(() => stored);
    context = await AppContext.create();
    const started = context;
    followLanguageSetting(() => started.settings().language);
    if (languageNote) started.log(languageNote);
    context.restoreOrOpen(urlsFromArgv(process.argv));
    startAgentPlatform(started).catch((error: unknown) => started.log(`agent platform failed to start: ${String(error)}`));
  });
  app.on('window-all-closed', () => app.quit());
}
