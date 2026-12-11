import { useEffect, useState, type JSX } from 'react';
import { getLocale, isLocale, setLocale, t, type MessageKey } from '../../../shared/i18n';
import type { InternalPage } from '../../../shared/types';
import { AboutPage } from './About';
import { BookmarksPage } from './Bookmarks';
import { DashboardPage } from './Dashboard';
import { DiagnosticsPage } from './Diagnostics';
import { DownloadsPage } from './Downloads';
import { ExtensionsPage } from './Extensions';
import { HistoryPage } from './History';
import { NewTab } from './NewTab';
import { PasswordsPage } from './Passwords';
import { SettingsPage } from './Settings';
import { subscribe } from './api';

/** The internal pages by host name (`bonnie://<page>/`): one file per page, listed here. */
const ROUTES: Record<InternalPage, { title: MessageKey; view: () => JSX.Element | null }> = {
  newtab: { title: 'newtab.title', view: NewTab },
  history: { title: 'history.title', view: HistoryPage },
  bookmarks: { title: 'bookmarks.title', view: BookmarksPage },
  downloads: { title: 'downloads.title', view: DownloadsPage },
  passwords: { title: 'passwords.title', view: PasswordsPage },
  settings: { title: 'settings.title', view: SettingsPage },
  extensions: { title: 'extensions.title', view: ExtensionsPage },
  dashboard: { title: 'dashboard.title', view: DashboardPage },
  diagnostics: { title: 'diagnostics.title', view: DiagnosticsPage },
  about: { title: 'about.title', view: AboutPage },
};

/** Shows the page of the current address, in the language of the interface. */
export function Router(): JSX.Element {
  const route = (ROUTES as Record<string, (typeof ROUTES)[InternalPage]>)[location.hostname] ?? ROUTES.about;
  const [locale, setCurrent] = useState(getLocale);

  // A change of the language arrives with the appearance of the pages and redraws the page.
  useEffect(
    () =>
      subscribe((event) => {
        const next = event['locale'];
        if (event.type !== 'appearance' || !isLocale(next) || next === getLocale()) return;
        setLocale(next);
        setCurrent(next);
      }),
    [],
  );

  useEffect(() => {
    document.title = t(route.title);
    document.documentElement.lang = locale;
  }, [route, locale]);

  const View = route.view;
  return <View />;
}
