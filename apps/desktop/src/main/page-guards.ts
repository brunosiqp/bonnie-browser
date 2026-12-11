import type { WebContents, WebFrameMain } from 'electron';
import { isInternalAddress } from '../shared/urls';

/** Origin of the document in the main frame; a blank document reports the origin that owns it. */
export function mainFrameOrigin(contents: WebContents): string | null {
  try {
    return contents.isDestroyed() ? null : contents.mainFrame.origin;
  } catch {
    return null;
  }
}

/**
 * Decides whether a navigation started by web content may proceed. A navigation towards one of
 * the browser's own pages is refused unless the document that started it is itself one of them.
 */
export function internalNavigationAllowed(targetUrl: string, initiatorUrl: string | null): boolean {
  if (!isInternalAddress(targetUrl)) return true;
  return initiatorUrl !== null && isInternalAddress(initiatorUrl);
}

/**
 * Refuses navigations that web content starts towards the browser's own pages, in tabs and
 * popups alike. Those pages are reached from the address field, the menus and other browser
 * pages only; what the person types and what the main process loads never passes through here.
 */
export function guardInternalNavigation(contents: WebContents): void {
  // Only a frame that is known and still there vouches for a navigation. When none is named,
  // the navigation is treated as coming from web content, whatever the tab shows at the moment.
  const initiatorUrl = (initiator: WebFrameMain | null | undefined): string | null => {
    try {
      return initiator ? initiator.url : null;
    } catch {
      return null;
    }
  };
  contents.on('will-frame-navigate', (details) => {
    if (!internalNavigationAllowed(details.url, initiatorUrl(details.initiator))) details.preventDefault();
  });
  contents.on('will-navigate', (details) => {
    if (!internalNavigationAllowed(details.url, initiatorUrl(details.initiator))) details.preventDefault();
  });
  // A server never sends a page into the browser's own pages.
  contents.on('will-redirect', (details) => {
    if (isInternalAddress(details.url)) details.preventDefault();
  });
}
