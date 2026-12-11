import { app, net } from 'electron';
import electronUpdater from 'electron-updater';
import { t, translate, type Locale, type MessageKey, type MessageParams } from '../../shared/i18n';
import { isNewerVersion, releasePageUrl, updateFeedOverride, versionFromFeed } from '../../shared/update';

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'up-to-date' | 'error' | 'unsupported';
  version?: string;
  message?: string;
  /** Where the new version can be downloaded by hand. Set for builds that do not update themselves. */
  downloadUrl?: string;
}

const LATEST_RELEASE_API = 'https://api.github.com/repos/brunosiqp/bonnie-browser/releases/latest';

/**
 * Background updates from GitHub Releases. On a test profile `BONNIE_UPDATE_URL` points the
 * updater at a feed on this machine instead, which is how the update path is exercised.
 *
 * The installed build downloads, verifies and installs a new version by itself. The
 * portable build cannot replace its own file: it only looks for a newer version and
 * points to the download.
 */
export class Updater {
  private status: UpdateStatus = { state: 'idle' };
  private announced: string | null = null;
  /** Feed taken from the environment, when it points at this machine. */
  private feed: string | null = null;

  constructor(
    private readonly log: (message: string) => void,
    private readonly changed: () => void,
    /** Called once per new version on builds that cannot install it themselves. */
    private readonly announce: (version: string, downloadUrl: string) => void = () => {},
    /** True on a profile directory given explicitly outside the data directory of the person. */
    testProfile = false,
  ) {
    const { autoUpdater } = electronUpdater;
    if (!app.isPackaged) {
      this.status = { state: 'unsupported', message: t('updates.unsupported') };
      return;
    }
    const override = updateFeedOverride(process.env['BONNIE_UPDATE_URL'], testProfile);
    this.feed = override.feed;
    if (override.ignored === 'profile') log('update: BONNIE_UPDATE_URL is ignored on this profile');
    else if (override.ignored === 'address') log('update: BONNIE_UPDATE_URL is ignored because it is not an address on this machine');
    if (this.portable) return;
    const feed = this.feed;
    if (feed) autoUpdater.setFeedURL({ provider: 'generic', url: feed });
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = /-/.test(app.getVersion());
    autoUpdater.logger = { info: (m: unknown) => log(`update: ${String(m)}`), warn: (m: unknown) => log(`update: ${String(m)}`), error: (m: unknown) => log(`update error: ${String(m)}`), debug: () => undefined };
    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking' }));
    autoUpdater.on('update-available', (info) => this.set({ state: 'available', version: info.version }));
    autoUpdater.on('update-not-available', () => this.set({ state: 'up-to-date' }));
    autoUpdater.on('download-progress', (progress) => this.set({ ...this.status, state: 'downloading', message: `${Math.round(progress.percent)}%` }));
    autoUpdater.on('update-downloaded', (info) => this.set({ state: 'ready', version: info.version, message: t('updates.restartToFinish') }));
    autoUpdater.on('error', (error) => this.set({ state: 'error', message: error.message.split('\n')[0] }));
  }

  private set(status: UpdateStatus): void {
    this.status = status;
    this.changed();
  }

  private get portable(): boolean {
    return Boolean(process.env['PORTABLE_EXECUTABLE_DIR']);
  }

  current(): UpdateStatus {
    // The two fixed texts are read again, so they follow a change of the interface language.
    if (this.status.state === 'unsupported') return { ...this.status, message: t('updates.unsupported') };
    if (this.status.state === 'ready') return { ...this.status, message: t('updates.restartToFinish') };
    return this.status;
  }

  /**
   * Looks for a new version and says what was found, in the language of the interface. The
   * check made at start asks for en-US, because its answer goes to the log.
   */
  async check(locale?: Locale): Promise<string> {
    const say = (key: MessageKey, params?: MessageParams): string => (locale ? translate(locale, key, params) : t(key, params));
    if (!app.isPackaged) return say(this.status.state === 'unsupported' ? 'updates.unsupported' : 'updates.unavailable');
    if (this.portable) return this.checkPortable(say);
    try {
      const result = await electronUpdater.autoUpdater.checkForUpdates();
      if (!result?.updateInfo || result.updateInfo.version === app.getVersion()) return say('updates.upToDate');
      return say('updates.downloading', { version: result.updateInfo.version });
    } catch (error) {
      return say('updates.checkFailed', { reason: String((error as Error).message).split('\n')[0] ?? '' });
    }
  }

  /** Reads the newest version from the feed, or from the latest GitHub release. */
  private async latestVersion(): Promise<string | null> {
    const feed = this.feed;
    if (feed) {
      const response = await net.fetch(new URL('latest.yml', feed.endsWith('/') ? feed : `${feed}/`).toString());
      if (!response.ok) throw new Error(`the update feed answered ${response.status}`);
      return versionFromFeed(await response.text());
    }
    const response = await net.fetch(LATEST_RELEASE_API, { headers: { accept: 'application/vnd.github+json' } });
    if (!response.ok) throw new Error(`the release list answered ${response.status}`);
    const release = (await response.json()) as { tag_name?: unknown };
    return typeof release.tag_name === 'string' ? release.tag_name.replace(/^v/, '') : null;
  }

  private async checkPortable(say: (key: MessageKey, params?: MessageParams) => string): Promise<string> {
    this.set({ state: 'checking' });
    try {
      const latest = await this.latestVersion();
      if (!latest || !isNewerVersion(latest, app.getVersion())) {
        this.set({ state: 'up-to-date' });
        return say('updates.upToDate');
      }
      const downloadUrl = releasePageUrl(latest);
      const message = t('updates.portableAvailable', { version: latest });
      this.log(`update: Found version ${latest} (portable build, download from ${downloadUrl})`);
      this.set({ state: 'available', version: latest, message, downloadUrl });
      if (this.announced !== latest) {
        this.announced = latest;
        this.announce(latest, downloadUrl);
      }
      return say('updates.portableAvailable', { version: latest });
    } catch (error) {
      const message = String((error as Error).message).split('\n')[0];
      this.set({ state: 'error', message });
      return say('updates.checkFailed', { reason: message ?? '' });
    }
  }

  installNow(): void {
    if (this.status.state === 'ready') electronUpdater.autoUpdater.quitAndInstall();
  }
}
