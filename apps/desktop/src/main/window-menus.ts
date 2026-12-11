import { clipboard, dialog, shell, type BaseWindow, type MenuItemConstructorOptions, type Session, type WebContents } from 'electron';
import { writeFileSync } from 'node:fs';
import { t } from '../shared/i18n';
import { newWindowStorage } from '../shared/link-windows';
import { menuAccelerator } from '../shared/shortcut-table';
import { NEWTAB_URL, type InternalPage, type TabGroup, type UiCommand, type UiSettings } from '../shared/types';
import { agentUrlAllowed, isInternalAddress, pageOpenUrlAllowed } from '../shared/urls';
import type { SiblingWindowRequest } from './window';

/** Image formats that cannot carry script, the only `data:` addresses opened from a page menu. */
const PLAIN_IMAGE_DATA = /^data:image\/(png|jpeg|gif|webp|avif|bmp)[;,]/i;

/** What the menus show of a tab. */
export interface MenuTab {
  id: string;
  url: string;
  title: string;
  pinned: boolean;
  muted: boolean;
  groupId: string | null;
}

/** What the menus of a browser window need from the window they belong to. */
export interface WindowMenuHost {
  readonly win: BaseWindow;
  /** True in the window of an agent session. */
  readonly agent: boolean;
  readonly isPrivate: boolean;
  readonly session: Session;
  tabCount(): number;
  closedCount(): number;
  groups(): readonly TabGroup[];
  settings(): UiSettings;
  activeWebContents(): WebContents | null;
  addTab(input: string, opts?: { background?: boolean; after?: string }): void;
  closeTab(id: string): void;
  reopenClosed(): void;
  zoom(delta: number | 'reset'): void;
  findInPage(): void;
  openInternal(page: InternalPage): void;
  /** Opens another window of what this one belongs to: the same user profile, regular or private. */
  openWindow(request: SiblingWindowRequest): void;
  updateSettings(patch: Partial<UiSettings>): void;
  command(command: UiCommand): void;
  quit(): void;
}

/** The menu behind the menu button of the toolbar. */
export function appMenuTemplate(host: WindowMenuHost): MenuItemConstructorOptions[] {
  const wc = host.activeWebContents();
  const settings = host.settings();
  return [
    { label: t('menus.app.newTab'), accelerator: menuAccelerator('new-tab'), click: () => host.addTab(NEWTAB_URL) },
    { label: t('menus.app.newWindow'), accelerator: menuAccelerator('new-window'), click: () => host.openWindow({}) },
    { label: t('menus.app.newPrivateWindow'), accelerator: menuAccelerator('new-private-window'), click: () => host.openWindow({ isPrivate: true }) },
    { type: 'separator' },
    { label: t('menus.app.history'), accelerator: menuAccelerator('history'), click: () => host.openInternal('history') },
    { label: t('menus.app.bookmarks'), accelerator: menuAccelerator('bookmarks'), click: () => host.openInternal('bookmarks') },
    { label: t('menus.app.downloads'), accelerator: menuAccelerator('downloads'), click: () => host.openInternal('downloads') },
    { label: t('menus.app.passwords'), click: () => host.openInternal('passwords') },
    { label: t('menus.app.extensions'), click: () => host.openInternal('extensions') },
    { type: 'separator' },
    { label: t('menus.app.agentDashboard'), click: () => host.openInternal('dashboard') },
    { type: 'separator' },
    {
      label: t('menus.app.zoom'),
      submenu: [
        { label: t('menus.app.zoomIn'), accelerator: menuAccelerator('zoom-in'), click: () => host.zoom(0.1) },
        { label: t('menus.app.zoomOut'), accelerator: menuAccelerator('zoom-out'), click: () => host.zoom(-0.1) },
        { label: t('menus.app.actualSize'), accelerator: menuAccelerator('zoom-reset'), click: () => host.zoom('reset') },
      ],
    },
    { label: t('menus.app.findInPage'), accelerator: menuAccelerator('find'), click: () => host.findInPage() },
    { label: t('menus.app.print'), accelerator: menuAccelerator('print'), click: () => wc?.print({ printBackground: true }) },
    {
      label: t('menus.app.showBookmarksBar'),
      type: 'checkbox',
      checked: settings.showBookmarksBar,
      click: () => host.updateSettings({ showBookmarksBar: !settings.showBookmarksBar }),
    },
    { label: t('menus.app.developerTools'), accelerator: menuAccelerator('developer-tools'), click: () => wc?.toggleDevTools() },
    { type: 'separator' },
    { label: t('menus.app.settings'), accelerator: menuAccelerator('settings'), click: () => host.openInternal('settings') },
    { label: t('menus.app.diagnostics'), click: () => host.openInternal('diagnostics') },
    { label: t('menus.app.about'), click: () => host.openInternal('about') },
    { type: 'separator' },
    { label: t('menus.app.quit'), click: () => host.quit() },
  ];
}

/** The menu of a tab in the tab strip or in the sidebar. */
export function tabMenuTemplate(host: WindowMenuHost, tab: MenuTab): MenuItemConstructorOptions[] {
  const { id } = tab;
  const groupItems: MenuItemConstructorOptions[] = host.groups().map((g) => ({
    label: g.name,
    type: 'radio',
    checked: tab.groupId === g.id,
    click: () => host.command({ type: 'tab-group', id, groupId: g.id }),
  }));
  // The tab keeps its storage: a private tab stays in its private session, and a tab of an agent session stays in its window.
  const storage = newWindowStorage({ agent: host.agent, isPrivate: host.isPrivate });
  return [
    { label: t('menus.tab.newTab'), click: () => host.addTab(NEWTAB_URL, { after: id }) },
    { label: t('menus.tab.duplicate'), click: () => host.command({ type: 'tab-duplicate', id }) },
    { label: t(tab.pinned ? 'menus.tab.unpin' : 'menus.tab.pin'), click: () => host.command({ type: 'tab-pin', id, pinned: !tab.pinned }) },
    { label: t(tab.muted ? 'menus.tab.unmute' : 'menus.tab.mute'), click: () => host.command({ type: 'tab-mute', id, muted: !tab.muted }) },
    { type: 'separator' },
    {
      label: t('menus.tab.moveToGroup'),
      submenu: [
        {
          label: t('menus.tab.newGroup'),
          click: () => host.command({ type: 'group-create', name: tab.title.slice(0, 24) || t('menus.tab.defaultGroupName'), color: host.settings().accent, tabIds: [id] }),
        },
        ...(tab.groupId ? [{ label: t('menus.tab.removeFromGroup'), click: () => host.command({ type: 'tab-group', id, groupId: null }) }] : []),
        ...(groupItems.length ? [{ type: 'separator' as const }, ...groupItems] : []),
      ],
    },
    {
      label: t('menus.tab.moveToNewWindow'),
      enabled: host.tabCount() > 1 && storage !== 'none',
      click: () => {
        const url = tab.url;
        if (storage === 'none') return;
        host.closeTab(id);
        host.openWindow(storage === 'same-private-session' ? { urls: [url], isPrivate: true, privateSession: host.session } : { urls: [url] });
      },
    },
    { type: 'separator' },
    { label: t('menus.tab.close'), click: () => host.closeTab(id) },
    { label: t('menus.tab.closeOthers'), enabled: host.tabCount() > 1, click: () => host.command({ type: 'tab-close-others', id }) },
    { label: t('menus.tab.reopenClosed'), enabled: host.closedCount() > 0, click: () => host.reopenClosed() },
  ];
}

/** The menu of a page, of a tab or of a popup window alike. */
export function pageMenuTemplate(host: WindowMenuHost, wc: WebContents, params: Electron.ContextMenuParams): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  // Addresses in the menu come from the page: they open under the same rules as `window.open`.
  const fromInternal = isInternalAddress(wc.isDestroyed() ? '' : wc.getURL());
  const mayOpen = (url: string): boolean => (host.agent ? agentUrlAllowed(url) : pageOpenUrlAllowed(url) || (fromInternal && isInternalAddress(url)));
  if (params.linkURL) {
    const openable = mayOpen(params.linkURL);
    items.push({ label: t('menus.page.openLinkInNewTab'), enabled: openable, click: () => host.addTab(params.linkURL, { background: true }) });
    // An agent session has one window; a link of a private window stays in its private session.
    const storage = newWindowStorage({ agent: host.agent, isPrivate: host.isPrivate });
    if (storage === 'same-private-session') {
      items.push({
        label: t('menus.page.openLinkInNewPrivateWindow'),
        enabled: openable,
        click: () => host.openWindow({ urls: [params.linkURL], isPrivate: true, privateSession: host.session }),
      });
    } else if (storage === 'profile') {
      items.push(
        { label: t('menus.page.openLinkInNewWindow'), enabled: openable, click: () => host.openWindow({ urls: [params.linkURL] }) },
        { label: t('menus.page.openLinkInPrivateWindow'), enabled: openable, click: () => host.openWindow({ urls: [params.linkURL], isPrivate: true }) },
      );
    }
    items.push({ label: t('menus.page.copyLink'), click: () => clipboard.writeText(params.linkURL) }, { type: 'separator' });
  }
  if (params.mediaType === 'image') {
    items.push(
      {
        label: t('menus.page.openImageInNewTab'),
        enabled: mayOpen(params.srcURL) || PLAIN_IMAGE_DATA.test(params.srcURL),
        click: () => host.addTab(params.srcURL, { background: true }),
      },
      { label: t('menus.page.saveImageAs'), click: () => wc.downloadURL(params.srcURL) },
      { label: t('menus.page.copyImage'), click: () => wc.copyImageAt(params.x, params.y) },
      { type: 'separator' },
    );
  }
  if (params.isEditable) {
    items.push(
      { role: 'undo', label: t('menus.edit.undo') },
      { role: 'redo', label: t('menus.edit.redo') },
      { type: 'separator' },
      { role: 'cut', label: t('menus.edit.cut') },
      { role: 'copy', label: t('menus.edit.copy') },
      { role: 'paste', label: t('menus.edit.paste') },
      { role: 'selectAll', label: t('menus.edit.selectAll') },
    );
  } else if (params.selectionText) {
    const text = params.selectionText.trim();
    items.push({ role: 'copy', label: t('menus.edit.copy') }, { label: t('menus.page.searchFor', { text: text.slice(0, 32) }), click: () => host.addTab(text) });
  } else if (!params.linkURL && params.mediaType === 'none') {
    items.push(
      { label: t('menus.page.back'), enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: t('menus.page.forward'), enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: t('menus.page.reload'), click: () => wc.reload() },
      { type: 'separator' },
      { label: t('menus.page.savePageAs'), click: () => wc.downloadURL(wc.getURL()) },
      { label: t('menus.page.print'), click: () => wc.print({ printBackground: true }) },
      { label: t('menus.page.viewSource'), click: () => host.addTab(`view-source:${wc.getURL()}`) },
    );
  }
  items.push({ type: 'separator' }, { label: t('menus.page.inspect'), click: () => wc.inspectElement(params.x, params.y) });
  return items;
}

/** The menu behind the share button of the toolbar, for the page of the active tab. */
export function shareMenuTemplate(host: WindowMenuHost, tab: MenuTab, wc: WebContents): MenuItemConstructorOptions[] {
  const shareable = /^https?:/.test(tab.url);
  return [
    { label: t('menus.share.copyLink'), enabled: shareable, click: () => clipboard.writeText(tab.url) },
    {
      label: t('menus.share.emailLink'),
      enabled: shareable,
      click: () => void shell.openExternal(`mailto:?subject=${encodeURIComponent(tab.title)}&body=${encodeURIComponent(tab.url)}`),
    },
    { label: t('menus.share.addToReadingList'), enabled: shareable, click: () => host.command({ type: 'reading-add' }) },
    { type: 'separator' },
    { label: t('menus.share.showReader'), enabled: shareable, click: () => host.command({ type: 'reader' }) },
    { label: t('menus.share.pictureInPicture'), enabled: shareable, click: () => host.command({ type: 'pip' }) },
    { type: 'separator' },
    {
      label: t('menus.share.saveAsPdf'),
      click: () => {
        void (async () => {
          const picked = await dialog.showSaveDialog(host.win, { defaultPath: `.pdf` });
          if (picked.filePath) writeFileSync(picked.filePath, await wc.printToPDF({ printBackground: true }));
        })();
      },
    },
    { label: t('menus.share.openInSystemBrowser'), enabled: shareable, click: () => void shell.openExternal(tab.url) },
  ];
}

/** A menu as plain data: what a test reads to see the labels and keys a menu was built with. */
export interface MenuModelItem {
  label?: string;
  type?: string;
  accelerator?: string;
  enabled?: boolean;
  checked?: boolean;
  submenu?: MenuModelItem[];
}

export function menuModel(template: readonly MenuItemConstructorOptions[]): MenuModelItem[] {
  return template.map((item) => ({
    ...(item.label !== undefined ? { label: item.label } : {}),
    ...(item.type !== undefined ? { type: item.type } : {}),
    ...(typeof item.accelerator === 'string' ? { accelerator: item.accelerator } : {}),
    ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
    ...(item.checked !== undefined ? { checked: item.checked } : {}),
    ...(Array.isArray(item.submenu) ? { submenu: menuModel(item.submenu) } : {}),
  }));
}
