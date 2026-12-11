import {
  type BrowserStore,
  exportBookmarksHtml,
  importChromiumBookmarksJson,
  importChromiumHistory,
  locateChromiumProfiles,
  parseBookmarksHtml,
  parsePasswordsCsv,
} from '@bonnie/browser-core';
import { app, dialog, ipcMain, shell, type WebContents } from 'electron';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppInfo, BookmarkNode, HistoryEntry, PasswordEntry, StartPageData, StartPageSections, Wallpaper } from '../shared/page-api';
import { t, type MessageKey } from '../shared/i18n';
import type { UiSettings, UserProfileListEntry, UserProfileSummary } from '../shared/types';
import { vaultStatusMessage } from '../shared/vault-notice';
import type { AppContext } from './context';
import { SEARCH_ENGINES } from './input';
import { isInternalUrl } from './internal';
import { withValidLanguage } from './locale';
import { hostPlatform } from './os';
import { onTestProfile } from './profile-location';
import { isDefaultBrowser, openDefaultAppsSettings } from './services/default-browser';
import { UserProfileError, summaryOf, type UserProfileErrorCode } from './user-profiles/registry';
import type { UserProfileRuntime } from './user-profiles/runtime';

/** A call of the bridge. `rt` is the user profile of the window the calling page is a tab of. */
type Handler = (args: unknown[], sender: WebContents, rt: UserProfileRuntime) => unknown;

const str = (value: unknown, max = 4096): string => {
  if (typeof value !== 'string' || value.length > max) throw new Error('Invalid argument');
  return value;
};

const DEFAULT_SECTIONS: StartPageSections = { favorites: true, frequent: true, privacy: true, readingList: true };
const WALLPAPERS: readonly Wallpaper[] = ['none', 'aurora', 'dune', 'tide', 'ember'];
const FLAGS = new Set(['blocking', 'httpsFirst', 'suspendTabs']);

export function appInfo(ctx: AppContext): AppInfo {
  return {
    version: app.getVersion(),
    chromium: process.versions.chrome ?? '',
    electron: process.versions.electron ?? '',
    node: process.versions.node,
    platform: `${hostPlatform} ${process.arch}`,
    userData: ctx.userData,
    isDefaultBrowser: isDefaultBrowser(),
    packaged: app.isPackaged,
  };
}

const USER_PROFILE_ERRORS: Record<UserProfileErrorCode, MessageKey> = {
  usernameRequired: 'userProfiles.error.usernameRequired',
  usernameInvalid: 'userProfiles.error.usernameInvalid',
  usernameTaken: 'userProfiles.error.usernameTaken',
  displayNameRequired: 'userProfiles.error.displayNameRequired',
  notFound: 'userProfiles.error.notFound',
};

/** Runs a change of the registry and turns its refusals into a text for the person. */
function registryChange<T>(change: () => T): T {
  try {
    return change();
  } catch (error) {
    if (error instanceof UserProfileError) throw new Error(t(USER_PROFILE_ERRORS[error.code]));
    throw error;
  }
}

/**
 * Registers the privileged bridge used by internal pages. Every call re-validates its sender
 * and is answered from the user profile of the window the sender is a tab of: no call names
 * a user profile to read from, and nothing is kept between calls that could mix two of them.
 */
export function registerPageBridge(ctx: AppContext): void {
  const bookmarkTree = (store: BrowserStore, parentId: string): BookmarkNode[] =>
    store.bookmarks.children(parentId).map((node) => ({
      id: node.id,
      title: node.title,
      ...(node.url ? { url: node.url, read: node.read } : { children: bookmarkTree(store, node.id) }),
    }));

  const handlers: Record<string, Handler> = {
    'app.info': () => appInfo(ctx),
    'app.appearance': (_args, _sender, rt) => ({ theme: rt.theme(), accent: rt.settings().accent }),
    'app.makeDefault': () => openDefaultAppsSettings(),
    'app.checkForUpdates': () => ctx.updater.check(),
    // The address comes from the update state kept in the main process, never from the page.
    'app.openUpdateDownload': (_args, _sender, rt) => {
      const url = ctx.updater.current().downloadUrl;
      if (url) ctx.openUrls([url], rt.summary().username);
      return Boolean(url);
    },
    'app.installUpdate': () => ctx.updater.installNow(),
    'app.allowInsecure': ([url], sender, rt) => {
      const target = str(url);
      if (!/^http:\/\//i.test(target)) throw new Error('Invalid argument');
      rt.network.allowInsecure(target);
      void sender.loadURL(target);
    },
    'app.clearBrowsingData': async (_args, _sender, rt) => {
      rt.store.history.clear();
      await rt.session.clearStorageData();
      await rt.session.clearCache();
      ctx.dataChanged(rt);
      return t('settings.clearData.done');
    },

    'newtab.data': (_args, sender, rt): StartPageData => {
      const { store } = rt;
      const summary = store.privacyStats.summary(30);
      const pages = new Set(summary.domains.map((d) => d.domain));
      return {
        favorites: store.bookmarks.children('bar').filter((n) => n.url).map((n) => ({ title: n.title, url: n.url! })),
        frequent: store.history.topSites(12).map((e) => ({ title: e.title, url: e.url, visits: e.visitCount })),
        readingList: store.bookmarks.readingList().map((n) => ({ id: n.id, title: n.title, url: n.url ?? '', read: n.read })),
        privacy: {
          days: 30,
          blocked: summary.total,
          sites: pages.size,
          top: summary.domains.slice(0, 5).map((d) => ({ domain: d.domain, count: d.total })),
          enabled: rt.pref('blocking', true),
        },
        sections: { ...DEFAULT_SECTIONS, ...rt.pref<Partial<StartPageSections>>('startSections', {}) },
        wallpaper: rt.pref<Wallpaper>('wallpaper', 'aurora'),
        isPrivate: ctx.controllerFor(sender)?.isPrivate ?? false,
      };
    },
    'newtab.configure': ([patch], _sender, rt) => {
      const input = (patch ?? {}) as { sections?: Partial<StartPageSections>; wallpaper?: Wallpaper };
      if (input.sections) {
        const next = { ...DEFAULT_SECTIONS, ...rt.pref<Partial<StartPageSections>>('startSections', {}) };
        for (const key of Object.keys(DEFAULT_SECTIONS) as (keyof StartPageSections)[]) {
          if (typeof input.sections[key] === 'boolean') next[key] = input.sections[key]!;
        }
        rt.setPref('startSections', next);
      }
      if (input.wallpaper && WALLPAPERS.includes(input.wallpaper)) rt.setPref('wallpaper', input.wallpaper);
    },

    'history.list': ([query, limit], _sender, { store }): HistoryEntry[] => {
      const max = Math.min(Number(limit) || 200, 1000);
      const text = typeof query === 'string' ? query.trim() : '';
      if (text) return store.history.search(text, max).map((e) => ({ url: e.url, title: e.title, at: e.lastVisitAt }));
      return store.history.recent(max).map((v) => ({ url: v.url, title: v.title, at: v.at }));
    },
    'history.remove': ([url], _sender, { store }) => void store.history.deleteUrl(str(url)),
    'history.clear': (_args, _sender, { store }) => store.history.clear(),

    'bookmarks.tree': (_args, _sender, { store }): BookmarkNode[] => [
      { id: 'bar', title: t('bookmarks.folder.favorites'), children: bookmarkTree(store, 'bar') },
      { id: 'other', title: t('bookmarks.folder.other'), children: bookmarkTree(store, 'other') },
      { id: 'reading-list', title: t('bookmarks.folder.readingList'), children: bookmarkTree(store, 'reading-list') },
    ],
    'bookmarks.remove': ([id], _sender, rt) => {
      rt.store.bookmarks.remove(str(id, 128));
      ctx.broadcast(rt);
    },
    'bookmarks.importHtml': async (_args, _sender, rt) => {
      const picked = await dialog.showOpenDialog({ title: t('bookmarks.import.dialogTitle'), filters: [{ name: t('bookmarks.fileType'), extensions: ['html', 'htm'] }], properties: ['openFile'] });
      const file = picked.filePaths[0];
      if (!file) return 0;
      const count = rt.store.bookmarks.importTree(parseBookmarksHtml(readFileSync(file, 'utf8')));
      ctx.dataChanged(rt);
      return count;
    },
    'bookmarks.exportHtml': async (_args, _sender, { store }) => {
      const picked = await dialog.showSaveDialog({ title: t('bookmarks.export.dialogTitle'), defaultPath: 'bonnie-bookmarks.html', filters: [{ name: t('bookmarks.fileType'), extensions: ['html'] }] });
      if (picked.filePath) writeFileSync(picked.filePath, exportBookmarksHtml(store.bookmarks.exportTree()));
    },

    'downloads.list': (_args, _sender, rt) => rt.downloads.list(),
    'downloads.open': ([id], _sender, rt) => rt.downloads.open(str(id, 128)),
    'downloads.show': ([id], _sender, rt) => rt.downloads.show(str(id, 128)),
    'downloads.cancel': ([id], _sender, rt) => rt.downloads.cancel(str(id, 128)),
    'downloads.remove': ([id], _sender, rt) => rt.downloads.remove(str(id, 128)),
    'downloads.clear': (_args, _sender, rt) => rt.downloads.clear(),

    'passwords.list': (_args, _sender, { store }): PasswordEntry[] => store.passwords.list().map((p) => ({ id: p.id, origin: p.origin, username: p.username })),
    'passwords.vaultStatus': (_args, _sender, rt): string | null => vaultStatusMessage(rt.vaultStatus()),
    'passwords.reveal': ([id], _sender, { store }) => store.passwords.reveal(str(id, 128)),
    'passwords.remove': ([id], _sender, { store }) => store.passwords.remove(str(id, 128)),
    'passwords.importCsv': async (_args, _sender, { store }) => {
      const picked = await dialog.showOpenDialog({ title: t('passwords.import.dialogTitle'), filters: [{ name: 'CSV', extensions: ['csv'] }], properties: ['openFile'] });
      const file = picked.filePaths[0];
      if (!file) return null;
      let imported = 0;
      for (const row of parsePasswordsCsv(readFileSync(file, 'utf8'))) {
        try {
          await store.passwords.save({ origin: row.url, username: row.username, password: row.password });
          imported++;
        } catch {
          /* skip rows without a usable origin */
        }
      }
      return { imported };
    },

    'settings.get': (_args, _sender, rt) => ({
      ui: rt.settings(),
      engines: SEARCH_ENGINES.map((e) => ({ id: e.id, name: e.name })),
      blocking: rt.pref('blocking', true),
      httpsFirst: rt.pref('httpsFirst', true),
      suspendTabs: rt.pref('suspendTabs', true),
      info: appInfo(ctx),
      importSources: locateChromiumProfiles().map((p) => ({ id: p.path, browser: p.browser === 'chrome' ? 'Google Chrome' : 'Microsoft Edge', profile: p.profile })),
      update: ctx.updater.current(),
    }),
    'settings.setUi': ([patch], _sender, rt) => rt.updateSettings(withValidLanguage((patch ?? {}) as Partial<UiSettings>)),
    'settings.setFlag': ([key, value], _sender, rt) => {
      if (typeof key !== 'string' || !FLAGS.has(key) || typeof value !== 'boolean') throw new Error('Invalid argument');
      rt.setPref(key, value);
      if (key === 'blocking' && value) void ctx.network.ensureEngine();
    },

    // The list names every user profile of this computer; their data is never part of it.
    'userProfiles.list': (_args, _sender, rt): UserProfileListEntry[] =>
      ctx.registry.list().map((entry) => ({
        ...summaryOf(entry),
        current: entry.id === rt.userProfileId,
        windows: [...ctx.windows].filter((w) => w.runtime.userProfileId === entry.id).length,
      })),
    'userProfiles.create': ([input]): UserProfileSummary => {
      const wanted = (input ?? {}) as { displayName?: unknown; username?: unknown };
      const username = typeof wanted.username === 'string' && wanted.username.trim() ? str(wanted.username, 128) : undefined;
      const created = registryChange(() => ctx.registry.create({ displayName: str(wanted.displayName, 256), ...(username === undefined ? {} : { username }) }));
      ctx.log(`user profile ${created.id} created`);
      ctx.broadcastPages({ type: 'data-changed' });
      return summaryOf(created);
    },
    'userProfiles.update': ([id, patch]): UserProfileSummary => {
      const wanted = (patch ?? {}) as { displayName?: unknown; username?: unknown };
      const updated = registryChange(() =>
        ctx.registry.update(str(id, 64), {
          ...(wanted.displayName === undefined ? {} : { displayName: str(wanted.displayName, 256) }),
          ...(wanted.username === undefined ? {} : { username: str(wanted.username, 128) }),
          // A name the person typed needs no further review.
          needsReview: false,
        }),
      );
      // The name shows in the windows of that user profile and in every list of them.
      ctx.broadcast();
      ctx.broadcastPages({ type: 'data-changed' });
      return summaryOf(updated);
    },
    'userProfiles.openWindow': async ([id]) => {
      const entry = ctx.registry.get(str(id, 64));
      if (!entry) throw new Error(t('userProfiles.error.notFound'));
      const controller = await ctx.openUserWindow(entry.id);
      controller.win.focus();
    },

    'import.run': ([id], _sender, rt) => {
      const { store } = rt;
      const source = locateChromiumProfiles().find((p) => p.path === id);
      if (!source) throw new Error('Import source not found');
      const result = { bookmarks: 0, history: 0 };
      if (source.bookmarksPath && existsSync(source.bookmarksPath)) {
        result.bookmarks = store.bookmarks.importTree(importChromiumBookmarksJson(readFileSync(source.bookmarksPath, 'utf8')));
      }
      if (source.historyPath && existsSync(source.historyPath)) {
        // The source browser may hold a lock on its database, so work on a private copy.
        const scratch = mkdtempSync(join(tmpdir(), 'bonnie-import-'));
        try {
          const copy = join(scratch, 'History');
          copyFileSync(source.historyPath, copy);
          result.history = store.history.addVisits(importChromiumHistory(copy, { limit: 50_000 }));
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      }
      ctx.dataChanged(rt);
      ctx.broadcast(rt);
      return result;
    },

    'diagnostics.snapshot': () => {
      const metrics = app.getAppMetrics();
      const processes = metrics
        .map((m) => ({ type: m.type, name: m.name ?? m.serviceName ?? '', memoryMB: Math.round(m.memory.workingSetSize / 1024), cpu: m.cpu.percentCPUUsage }))
        .sort((a, b) => b.memoryMB - a.memoryMB);
      return {
        info: appInfo(ctx),
        processes,
        totals: {
          memoryMB: processes.reduce((sum, p) => sum + p.memoryMB, 0),
          processes: processes.length,
          uptimeSec: Math.round(process.uptime()),
          windows: ctx.windows.size,
          tabs: [...ctx.windows].reduce((sum, w) => sum + w.state().tabs.length, 0),
        },
        platform: ctx.platformStatus(),
        log: ctx.logTail(200),
      };
    },
    'diagnostics.openLogs': () => shell.openPath(ctx.logDir),

    'extensions.list': (_args, _sender, rt) => rt.extensions.list(),
    'extensions.install': ([input], _sender, rt) => rt.extensions.installFromStore(str(input, 512), process.versions.chrome ?? '130.0.0.0'),
    'extensions.loadUnpacked': async (_args, _sender, rt) => {
      const picked = await dialog.showOpenDialog({ title: t('extensions.loadUnpacked.dialogTitle'), properties: ['openDirectory'] });
      return picked.filePaths[0] ? rt.extensions.loadUnpacked(picked.filePaths[0]) : null;
    },
    'extensions.remove': ([id], _sender, rt) => {
      const value = str(id, 64);
      if (!/^[a-p]{32}$/.test(value)) throw new Error('Unknown extension');
      return rt.extensions.remove(value);
    },

    'platform.info': () => ctx.platformInfo(),
    'platform.request': ([method, path, body]) => ctx.platformRequest(str(method, 8), str(path, 2048), body),
  };

  /**
   * What the end-to-end tests use to put data where only a native dialog could: a saved
   * password and a site permission, in the user profile of the calling window like every
   * other call. They exist only on a data directory given for a test run.
   */
  const testHandlers: Record<string, Handler> = {
    'testing.savePassword': async ([origin, username, password], _sender, { store }) => {
      await store.passwords.save({ origin: str(origin, 512), username: str(username, 512), password: str(password, 1024) });
    },
    'testing.setSitePermission': ([origin, name, decision], _sender, { store }) => {
      if (decision !== 'allow' && decision !== 'block') throw new Error('Invalid argument');
      store.siteSettings.setPermission(str(origin, 512), str(name, 64), decision);
    },
    'testing.sitePermission': ([origin, name], _sender, { store }) => store.siteSettings.getPermission(str(origin, 512), str(name, 64)),
  };

  ipcMain.handle('bonnie:page', async (event, method: unknown, args: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null || !isInternalUrl(frame.url)) throw new Error('Forbidden');
    // Only a tab of a window of a user profile may use the bridge: agent sessions and detached
    // popups never do. The user profile is that of the window, looked up again on every call.
    const owner = ctx.controllerFor(event.sender);
    if (!owner || (owner.owner.kind !== 'user' && owner.owner.kind !== 'private')) throw new Error('Forbidden');
    const runtime = ctx.openRuntime(owner.owner.profileId);
    if (!runtime || owner.runtime !== runtime) throw new Error('Forbidden');
    if (typeof method !== 'string' || !Array.isArray(args)) throw new Error('Unknown method');
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : onTestProfile() && Object.hasOwn(testHandlers, method) ? testHandlers[method] : undefined;
    if (!handler) throw new Error('Unknown method');
    return handler(args, event.sender, runtime);
  });
}
