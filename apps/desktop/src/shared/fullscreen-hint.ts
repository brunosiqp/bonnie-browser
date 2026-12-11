/** The notice the browser shows on top of a page that entered full screen. */
import { t } from './i18n';
import { formatOrigin, popupDisplay } from './popup';

export const FULLSCREEN_HINT_MS = 4500;
export const FULLSCREEN_HINT_SIZE = { width: 520, height: 46 } as const;
/** Marks the notice document, so it can be told apart from pages. */
export const FULLSCREEN_HINT_MARKER = 'bonnie-fullscreen-hint';

const HOST_MAX = 48;

function who(url: string, ownerOrigin: string | null): string {
  const shown = popupDisplay(url, ownerOrigin, null);
  // Addresses without a host (a blank or self-contained document) have no origin worth naming.
  return shown.host && shown.scheme !== 'about:' ? formatOrigin(shown, HOST_MAX) : t('chrome.hint.thisPage');
}

/** "<origin> is in full screen. Press Esc to exit." with the origin taken from the parsed address. */
export function fullscreenHintText(url: string, ownerOrigin: string | null = null): string {
  return t('chrome.hint.fullscreen', { who: who(url, ownerOrigin) });
}

/** The notice for a page that took hold of the mouse pointer. */
export function pointerLockHintText(url: string, ownerOrigin: string | null = null): string {
  return t('chrome.hint.pointerLock', { who: who(url, ownerOrigin) });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A self-contained document for the notice: fixed markup, the text escaped, nothing loaded or run. */
export function fullscreenHintDocument(text: string, dark: boolean): string {
  const [background, color] = dark ? ['#2c2c2e', '#f2f2f4'] : ['#1d1d1f', '#ffffff'];
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    `<meta name="${FULLSCREEN_HINT_MARKER}" content="1">` +
    '<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}' +
    `body{display:flex;align-items:center;justify-content:center;font:13px/1.2 system-ui,"Segoe UI",sans-serif;color:${color}}` +
    `#hint{max-width:100%;box-sizing:border-box;padding:10px 18px;border-radius:10px;background:${background};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;user-select:none}` +
    '</style></head><body>' +
    `<div id="hint" role="status">${escapeHtml(text)}</div>` +
    '</body></html>'
  );
}

/** The notice document as an address the browser can load without touching the disk or the network. */
export function fullscreenHintUrl(text: string, dark: boolean): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(fullscreenHintDocument(text, dark))}`;
}
