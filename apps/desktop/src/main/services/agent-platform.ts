import { createPlatform, DEFAULT_PORT, type Platform } from '@bonnie/platform';
import { Vault } from '@bonnie/vault';
import { app } from 'electron';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { AppContext } from '../context';
import { ElectronTabDriver } from './agent-driver';
import { OsKeyProvider } from './key-store';

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/**
 * Runs the agent platform inside the browser. It listens on the loopback interface only and
 * keeps its data apart from every user profile, under `<userData>/platform`. There is one
 * platform for the app, whichever user profiles are open.
 */
export async function startAgentPlatform(ctx: AppContext): Promise<Platform | null> {
  if (process.env['BONNIE_PLATFORM'] === '0' || !ctx.appSettings.get('platformEnabled', true)) {
    ctx.log('agent platform disabled');
    return null;
  }
  const wanted = Number(process.env['BONNIE_PLATFORM_PORT'] ?? ctx.appSettings.get('platformPort', DEFAULT_PORT));
  const port = Number.isInteger(wanted) && wanted > 0 && wanted < 65536 && (await portIsFree(wanted)) ? wanted : 0;
  const dataDir = join(ctx.userData, 'platform');
  // Credentials of identities and provider keys are wrapped by the operating system, like the personal vault.
  const protectedVault = (file: string): Vault =>
    new Vault(join(dataDir, file), new OsKeyProvider(join(dataDir, `${file}.key`), join(dataDir, file), (line) => ctx.log(line)));
  const platform = createPlatform({
    dataDir,
    vault: protectedVault('vault.json'),
    resources: { vault: protectedVault('resources.vault') },
    port,
    host: '127.0.0.1',
    drivers: { 'electron-tab': new ElectronTabDriver(ctx) },
  });
  await platform.start();
  ctx.log(`agent platform listening on ${platform.url}`);

  // The installed app carries the command line client next to its resources.
  const cli = app.isPackaged ? join(process.resourcesPath, 'cli', 'bonnie.cmd') : 'bonnie';
  ctx.platform = {
    info: () => ({ running: true, url: platform.url, apiKey: platform.apiKey, mcpCommand: cli }),
    sessions: () => platform.engine.list().length,
    live: () =>
      platform.engine
        .list()
        .filter((s) => s.phase !== 'terminated')
        .map((s) => {
          const page = s.controller?.activePage();
          return { id: s.id, title: page?.title ?? '', url: page?.url ?? '', driver: s.driverName, phase: s.phase };
        })
        .reverse(),
    request: async (method, path, body) => {
      if (!path.startsWith('/')) throw new Error('The path must start with a slash.');
      const response = await platform.app.inject({
        method: method.toUpperCase() as 'GET',
        url: path,
        headers: { host: `127.0.0.1:${platform.port}`, 'bonnie-api-key': platform.apiKey, ...(body === undefined || body === null ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined || body === null ? {} : { payload: JSON.stringify(body) }),
      });
      const text = response.body;
      let parsed: unknown = text;
      if ((response.headers['content-type'] ?? '').toString().includes('json')) {
        try {
          parsed = JSON.parse(text);
        } catch {
          /* keep the raw text */
        }
      }
      if (response.statusCode >= 400) {
        const message = (parsed as { error?: { message?: string } })?.error?.message ?? `Request failed with status ${response.statusCode}`;
        throw new Error(message);
      }
      return parsed;
    },
  };
  let stopping = false;
  app.on('before-quit', (event) => {
    if (stopping) return;
    stopping = true;
    event.preventDefault();
    const done = (): void => app.quit();
    void Promise.race([platform.stop(), new Promise((resolve) => setTimeout(resolve, 4000))]).then(done, done);
  });
  return platform;
}
