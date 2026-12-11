import { createProfile, listProfiles, openProfile, removeProfile, renameProfile } from './services/profiles';
import {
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
import { t } from '../shared/i18n';
import type { UiSettings } from '../shared/types';
import { vaultStatusMessage } from '../shared/vault-notice';
import type { AppContext } from './context';
import { SEARCH_ENGINES } from './input';
import { isInternalUrl } from './internal';
import { withValidLanguage } from './locale';
import { hostPlatform } from './os';
import { isDefaultBrowser, openDefaultAppsSettings } from './services/default-browser';

type Handler = (args: unknown[], sender: WebContents) => unknown;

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

/** Registers the privileged bridge used by internal pages. Every call re-validates its sender. */
export function registerPageBridge(ctx: AppContext): void {
  const { store } = ctx.profileData;
  const changed = (): void => ctx.broadcastPages({ type: 'data-changed' });

  const bookmarkTree = (parentId: string): BookmarkNode[] =>
    store.bookmarks.children(parentId).map((node) => ({
      id: node.id,
      title: node.title,
      ...(node.url ? { url: node.url, read: node.read } : { children: bookmarkTree(node.id) }),
    }));

  const handlers: Record<string, Handler> = {
    'app.info': () => appInfo(ctx),
    'app.appearance': () => ({ theme: ctx.theme(), accent: ctx.settings().accent }),
    'app.makeDefault': () => openDefaultAppsSettings(),
    'app.checkForUpdates': () => ctx.updater.check(),
    // The address comes from the update state kept in the main process, never from the page.
    'app.openUpdateDownload': () => {
      const url = ctx.updater.current().downloadUrl;
      if (url) ctx.openUrls([url]);
      return Boolean(url);
    },
    'app.installUpdate': () => ctx.updater.installNow(),
    'app.allowInsecure': ([url], sender) => {
      const target = str(url);
      if (!/^http:\/\//i.test(target)) throw new Error('Invalid argument');
      ctx.network.allowInsecure(target);
      void sender.loadURL(target);
    },
    'app.clearBrowsingData': async () => {
      store.history.clear();
      await ctx.profileSession().clearStorageData();
      await ctx.profileSession().clearCache();
      changed();
      return t('settings.clearData.done');
    },

    'newtab.data': (_args, sender): StartPageData => {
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
          enabled: ctx.pref('blocking', true),
        },
        sections: { ...DEFAULT_SECTIONS, ...ctx.pref<Partial<StartPageSections>>('startSections', {}) },
        wallpaper: ctx.pref<Wallpaper>('wallpaper', 'aurora'),
        isPrivate: ctx.controllerFor(sender)?.isPrivate ?? false,
      };
    },
    'newtab.configure': ([patch]) => {
      const input = (patch ?? {}) as { sections?: Partial<StartPageSections>; wallpaper?: Wallpaper };
      if (input.sections) {
        const next = { ...DEFAULT_SECTIONS, ...ctx.pref<Partial<StartPageSections>>('startSections', {}) };
        for (const key of Object.keys(DEFAULT_SECTIONS) as (keyof StartPageSections)[]) {
          if (typeof input.sections[key] === 'boolean') next[key] = input.sections[key]!;
        }
        ctx.setPref('startSections', next);
      }
      if (input.wallpaper && WALLPAPERS.includes(input.wallpaper)) ctx.setPref('wallpaper', input.wallpaper);
    },

    'history.list': ([query, limit]): HistoryEntry[] => {
      const max = Math.min(Number(limit) || 200, 1000);
      const text = typeof query === 'string' ? query.trim() : '';
      if (text) return store.history.search(text, max).map((e) => ({ url: e.url, title: e.title, at: e.lastVisitAt }));
      return store.history.recent(max).map((v) => ({ url: v.url, title: v.title, at: v.at }));
    },
    'history.remove': ([url]) => void store.history.deleteUrl(str(url)),
    'history.clear': () => store.history.clear(),

    'bookmarks.tree': (): BookmarkNode[] => [
      { id: 'bar', title: t('bookmarks.folder.favorites'), children: bookmarkTree('bar') },
      { id: 'other', title: t('bookmarks.folder.other'), children: bookmarkTree('other') },
      { id: 'reading-list', title: t('bookmarks.folder.readingList'), children: bookmarkTree('reading-list') },
    ],
    'bookmarks.remove': ([id]) => {
      store.bookmarks.remove(str(id, 128));
      ctx.broadcast();
    },
    'bookmarks.importHtml': async () => {
      const picked = await dialog.showOpenDialog({ title: t('bookmarks.import.dialogTitle'), filters: [{ name: t('bookmarks.fileType'), extensions: ['html', 'htm'] }], properties: ['openFile'] });
      const file = picked.filePaths[0];
      if (!file) return 0;
      const count = store.bookmarks.importTree(parseBookmarksHtml(readFileSync(file, 'utf8')));
      changed();
      return count;
    },
    'bookmarks.exportHtml': async () => {
      const picked = await dialog.showSaveDialog({ title: t('bookmarks.export.dialogTitle'), defaultPath: 'bonnie-bookmarks.html', filters: [{ name: t('bookmarks.fileType'), extensions: ['html'] }] });
      if (picked.filePath) writeFileSync(picked.filePath, exportBookmarksHtml(store.bookmarks.exportTree()));
    },

    'downloads.list': () => ctx.downloads.list(),
    'downloads.open': ([id]) => ctx.downloads.open(str(id, 128)),
    'downloads.show': ([id]) => ctx.downloads.show(str(id, 128)),
    'downloads.cancel': ([id]) => ctx.downloads.cancel(str(id, 128)),
    'downloads.remove': ([id]) => ctx.downloads.remove(str(id, 128)),
    'downloads.clear': () => ctx.downloads.clear(),

    'passwords.list': (): PasswordEntry[] => store.passwords.list().map((p) => ({ id: p.id, origin: p.origin, username: p.username })),
    'passwords.vaultStatus': (): string | null => vaultStatusMessage(ctx.vaultStatus()),
    'passwords.reveal':([id]) => store.passwords.reveal(str(id, 128)),
    'passwords.remove': ([id]) => store.passwords.remove(str(id, 128)),
    'passwords.importCsv': async () => {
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

    'settings.get': () => ({
      ui: ctx.settings(),
      engines: SEARCH_ENGINES.map((e) => ({ id: e.id, name: e.name })),
      blocking: ctx.pref('blocking', true),
      httpsFirst: ctx.pref('httpsFirst', true),
      suspendTabs: ctx.pref('suspendTabs', true),
      info: appInfo(ctx),
      importSources: locateChromiumProfiles().map((p) => ({ id: p.path, browser: p.browser === 'chrome' ? 'Google Chrome' : 'Microsoft Edge', profile: p.profile })),
      update: ctx.updater.current(),
    }),
    'settings.setUi': ([patch]) => ctx.updateSettings(withValidLanguage((patch ?? {}) as Partial<UiSettings>)),
    'settings.setFlag': ([key, value]) => {
      if (typeof key !== 'string' || !FLAGS.has(key) || typeof value !== 'boolean') throw new Error('Invalid argument');
      ctx.setPref(key, value);
      if (key === 'blocking' && value) void ctx.network.ensureEngine();
    },

    'profiles.list': () => listProfiles(),
    'profiles.create': ([name]) => createProfile(str(name, 80)),
    'profiles.rename': ([id, name]) => {
      renameProfile(str(id, 64), str(name, 80));
      ctx.broadcast();
    },
    'profiles.open': ([id]) => openProfile(str(id, 64)),
    'profiles.remove': ([id]) => removeProfile(str(id, 64)),

    'import.run': ([id]) => {
      const profile = locateChromiumProfiles().find((p) => p.path === id);
      if (!profile) throw new Error('Profile not found');
      const result = { bookmarks: 0, history: 0 };
      if (profile.bookmarksPath && existsSync(profile.bookmarksPath)) {
        result.bookmarks = store.bookmarks.importTree(importChromiumBookmarksJson(readFileSync(profile.bookmarksPath, 'utf8')));
      }
      if (profile.historyPath && existsSync(profile.historyPath)) {
        // The source browser may hold a lock on its database, so work on a private copy.
        const scratch = mkdtempSync(join(tmpdir(), 'bonnie-import-'));
        try {
          const copy = join(scratch, 'History');
          copyFileSync(profile.historyPath, copy);
          result.history = store.history.addVisits(importChromiumHistory(copy, { limit: 50_000 }));
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      }
      changed();
      ctx.broadcast();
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

    'extensions.list': () => ctx.extensions.list(),
    'extensions.install': ([input]) => ctx.extensions.installFromStore(str(input, 512), process.versions.chrome ?? '130.0.0.0'),
    'extensions.loadUnpacked': async () => {
      const picked = await dialog.showOpenDialog({ title: t('extensions.loadUnpacked.dialogTitle'), properties: ['openDirectory'] });
      return picked.filePaths[0] ? ctx.extensions.loadUnpacked(picked.filePaths[0]) : null;
    },
    'extensions.remove': ([id]) => {
      const value = str(id, 64);
      if (!/^[a-p]{32}$/.test(value)) throw new Error('Unknown extension');
      return ctx.extensions.remove(value);
    },

    'platform.info': () => ctx.platformInfo(),
    'platform.request': ([method, path, body]) => ctx.platformRequest(str(method, 8), str(path, 2048), body),
  };

  ipcMain.handle('bonnie:page', async (event, method: unknown, args: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null || !isInternalUrl(frame.url)) throw new Error('Forbidden');
    // Only a tab of a personal window may use the bridge: agent sessions and detached popups never do.
    const owner = ctx.controllerFor(event.sender);
    if (!owner || owner.agentId !== null) throw new Error('Forbidden');
    if (typeof method !== 'string' || !Object.hasOwn(handlers, method) || !Array.isArray(args)) throw new Error('Unknown method');
    return handlers[method]!(args, event.sender);
  });
}
