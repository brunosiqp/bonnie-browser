import { StrictMode, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import '../theme.css';
import './pages.css';
import { DashboardPage } from './Dashboard';
import { NewTab } from './NewTab';
import { AboutPage, BookmarksPage, DiagnosticsPage, DownloadsPage, ExtensionsPage, HistoryPage, PasswordsPage, SettingsPage } from './Pages';
import { call, subscribe } from './api';

const routes: Record<string, { title: string; view: () => JSX.Element | null }> = {
  newtab: { title: 'Start Page', view: NewTab },
  history: { title: 'History', view: HistoryPage },
  bookmarks: { title: 'Bookmarks', view: BookmarksPage },
  downloads: { title: 'Downloads', view: DownloadsPage },
  passwords: { title: 'Passwords', view: PasswordsPage },
  settings: { title: 'Settings', view: SettingsPage },
  extensions: { title: 'Extensions', view: ExtensionsPage },
  dashboard: { title: 'Agent Platform', view: DashboardPage },
  diagnostics: { title: 'Diagnostics', view: DiagnosticsPage },
  about: { title: 'About Bonnie', view: AboutPage },
};

const route = routes[location.hostname] ?? routes['about']!;
document.title = route.title;

interface Appearance {
  theme: 'light' | 'dark';
  accent: string;
}

function applyAppearance(appearance: Appearance): void {
  document.documentElement.dataset['theme'] = appearance.theme;
  document.documentElement.style.setProperty('--accent', appearance.accent);
}

applyAppearance({ theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', accent: '#0a84ff' });
void call<Appearance>('app.appearance').then(applyAppearance).catch(() => undefined);
subscribe((event) => {
  if (event.type === 'appearance') applyAppearance(event as unknown as Appearance);
});

const View = route.view;
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <View />
  </StrictMode>,
);
