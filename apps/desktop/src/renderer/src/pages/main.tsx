import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_LOCALE, isLocale, setLocale } from '../../../shared/i18n';
import '../theme.css';
import './pages.css';
import { call, subscribe } from './api';
import { Router } from './router';

// Known before the first text is drawn: the preload script asked the main process for it.
const initialLocale: unknown = window.bonniePage?.locale;
setLocale(isLocale(initialLocale) ? initialLocale : DEFAULT_LOCALE);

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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Router />
  </StrictMode>,
);
