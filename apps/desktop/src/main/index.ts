import { app, protocol } from 'electron';
import { join } from 'node:path';
import { INTERNAL_SCHEME } from '../shared/types';
import { startAgentPlatform } from './services/agent-platform';
import { selectProfileFromArgv } from './services/profiles';
import { AppContext } from './context';

const customUserData = process.env['BONNIE_USER_DATA'];
if (customUserData) app.setPath('userData', customUserData);
else if (!app.isPackaged) app.setPath('userData', join(app.getPath('appData'), 'Bonnie Browser Dev'));

selectProfileFromArgv(process.argv);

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
    context = await AppContext.create();
    context.restoreOrOpen(urlsFromArgv(process.argv));
    const started = context;
    startAgentPlatform(started).catch((error: unknown) => started.log(`agent platform failed to start: ${String(error)}`));
  });
  app.on('window-all-closed', () => app.quit());
}
