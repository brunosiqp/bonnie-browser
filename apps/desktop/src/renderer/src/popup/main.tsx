import { StrictMode, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { setLocale, t, type MessageKey } from '../../../shared/i18n';
import { formatOrigin, truncateHostLeft, type PopupBarState, type PopupSecurity } from '../../../shared/popup';
import { Icon, type IconName } from '../icons';
import './popup.css';

declare global {
  interface Window {
    bonniePopupBar: { onState(listener: (state: PopupBarState) => void): () => void };
  }
}

const ICONS: Record<PopupSecurity, IconName> = {
  secure: 'lock',
  insecure: 'warn',
  'certificate-error': 'warn',
  error: 'globe',
  local: 'globe',
  internal: 'star',
  neutral: 'globe',
};

const LABELS: Record<PopupSecurity, MessageKey> = {
  secure: 'chrome.popup.secure',
  insecure: 'chrome.popup.insecure',
  'certificate-error': 'chrome.popup.certificateError',
  error: 'chrome.popup.error',
  local: 'chrome.popup.local',
  internal: 'chrome.popup.internal',
  neutral: 'chrome.popup.neutral',
};

/** Indicators that are spelled out next to the icon, not only in its tooltip. */
const SPELLED_OUT: readonly PopupSecurity[] = ['insecure', 'certificate-error'];

/** Rough width of one character of the origin text, used to converge on a fitting length quickly. */
const CHAR_WIDTH = 7;

function Bar(): JSX.Element | null {
  const [state, setState] = useState<PopupBarState | null>(null);
  const [maxHost, setMaxHost] = useState(Number.POSITIVE_INFINITY);
  const text = useRef<HTMLSpanElement>(null);

  useEffect(
    () =>
      window.bonniePopupBar.onState((next) => {
        setState(next);
        setMaxHost(Number.POSITIVE_INFINITY);
      }),
    [],
  );

  useEffect(() => {
    const refit = (): void => setMaxHost(Number.POSITIVE_INFINITY);
    window.addEventListener('resize', refit);
    return () => window.removeEventListener('resize', refit);
  }, []);

  useEffect(() => {
    if (state) document.documentElement.dataset['theme'] = state.theme;
  }, [state]);

  // A host that does not fit loses characters on its left until it does: the end stays visible.
  useLayoutEffect(() => {
    const element = text.current;
    if (!element || !state) return;
    const overflow = element.scrollWidth - element.clientWidth;
    const current = Math.min(maxHost, state.host.length);
    if (overflow > 0 && current > 2) setMaxHost(Math.max(2, current - Math.max(1, Math.ceil(overflow / CHAR_WIDTH))));
  });

  if (!state) return null;
  // The language arrives with the state of the strip, the only thing this view receives.
  setLocale(state.locale);
  const label = t(LABELS[state.security]);
  const origin = formatOrigin(state);
  const host = Number.isFinite(maxHost) ? truncateHostLeft(state.host, maxHost) : state.host;
  return (
    <div className={`bar security-${state.security}`} role="group" aria-label={t('chrome.popup.label', { security: label, origin })}>
      <span className="indicator" title={label}>
        <Icon name={ICONS[state.security]} size={13} />
        {SPELLED_OUT.includes(state.security) && <span className="indicator-label">{label}</span>}
      </span>
      <span id="origin" className="origin" ref={text} title={origin} data-origin={origin} data-security={state.security}>
        <span className="origin-scheme">{state.scheme}</span>
        <span className="origin-host">{host}</span>
        <span className="origin-port">{state.port}</span>
      </span>
      {state.loading && <span className="progress" aria-label={t('chrome.loading')} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Bar />
  </StrictMode>,
);
