import { app } from 'electron';
import electronUpdater from 'electron-updater';

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'up-to-date' | 'error' | 'unsupported';
  version?: string;
  message?: string;
}

/**
 * Background updates from GitHub Releases. `BONNIE_UPDATE_URL` points the updater at a
 * generic feed instead, which is how the update path is exercised locally.
 */
export class Updater {
  private status: UpdateStatus = { state: 'idle' };

  constructor(
    private readonly log: (message: string) => void,
    private readonly changed: () => void,
  ) {
    const { autoUpdater } = electronUpdater;
    if (!this.supported) {
      this.status = { state: 'unsupported', message: 'Updates are delivered through the installed version.' };
      return;
    }
    const feed = process.env['BONNIE_UPDATE_URL'];
    if (feed) autoUpdater.setFeedURL({ provider: 'generic', url: feed });
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = /-/.test(app.getVersion());
    autoUpdater.logger = { info: (m: unknown) => log(`update: ${String(m)}`), warn: (m: unknown) => log(`update: ${String(m)}`), error: (m: unknown) => log(`update error: ${String(m)}`), debug: () => undefined };
    const set = (status: UpdateStatus): void => {
      this.status = status;
      this.changed();
    };
    autoUpdater.on('checking-for-update', () => set({ state: 'checking' }));
    autoUpdater.on('update-available', (info) => set({ state: 'available', version: info.version }));
    autoUpdater.on('update-not-available', () => set({ state: 'up-to-date' }));
    autoUpdater.on('download-progress', (progress) => set({ ...this.status, state: 'downloading', message: `${Math.round(progress.percent)}%` }));
    autoUpdater.on('update-downloaded', (info) => set({ state: 'ready', version: info.version, message: 'Restart Bonnie to finish updating.' }));
    autoUpdater.on('error', (error) => set({ state: 'error', message: error.message.split('\n')[0] }));
  }

  private get supported(): boolean {
    return app.isPackaged && !process.env['PORTABLE_EXECUTABLE_DIR'];
  }

  current(): UpdateStatus {
    return this.status;
  }

  async check(): Promise<string> {
    if (!this.supported) return this.status.message ?? 'Updates are not available in this build.';
    try {
      const result = await electronUpdater.autoUpdater.checkForUpdates();
      if (!result?.updateInfo || result.updateInfo.version === app.getVersion()) return 'Bonnie is up to date.';
      return `Version ${result.updateInfo.version} is being downloaded and will be installed when you quit.`;
    } catch (error) {
      return `Could not check for updates: ${String((error as Error).message).split('\n')[0]}`;
    }
  }

  installNow(): void {
    if (this.status.state === 'ready') electronUpdater.autoUpdater.quitAndInstall();
  }
}
