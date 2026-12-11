/** Limits on the windows and tabs one page may have the browser open for it. */
import { t } from './i18n';

export interface OpenLimits {
  /** Popup windows one opener may have open at the same time. */
  maxLivePopups: number;
  /** Popup windows all pages of one browser window may have open together. */
  maxWindowPopups: number;
  /** Tabs and popups one opener may open within `windowMs`. */
  maxOpens: number;
  windowMs: number;
}

export const DEFAULT_OPEN_LIMITS: OpenLimits = { maxLivePopups: 5, maxWindowPopups: 20, maxOpens: 10, windowMs: 10_000 };

export type OpenDecision = 'allow' | 'too-many-popups' | 'too-fast';

/**
 * Decides, per opening page, whether one more `window.open` goes through. Refused requests do
 * not count against the rate, so a page that stops asking gets its allowance back.
 */
export class OpenLimiter {
  private readonly opens = new Map<number, number[]>();
  private readonly announced = new Map<number, number>();

  constructor(private readonly limits: OpenLimits = DEFAULT_OPEN_LIMITS) {}

  /**
   * @param opener stable id of the page the allowance belongs to. A popup that opens further
   *   windows spends the allowance of the tab its chain started from, so a chain of popups is
   *   bounded like a single page.
   * @param popup true when the request would create a popup window rather than a tab
   * @param livePopups popup windows of that opener (its whole chain) that are open right now
   * @param windowPopups popup windows of the whole browser window that are open right now
   */
  request(opener: number, popup: boolean, livePopups: number, now: number = Date.now(), windowPopups = 0): OpenDecision {
    const recent = (this.opens.get(opener) ?? []).filter((at) => now - at < this.limits.windowMs);
    let decision: OpenDecision = 'allow';
    if (popup && (livePopups >= this.limits.maxLivePopups || windowPopups >= this.limits.maxWindowPopups)) decision = 'too-many-popups';
    else if (recent.length >= this.limits.maxOpens) decision = 'too-fast';
    if (decision === 'allow') recent.push(now);
    if (recent.length > 0) this.opens.set(opener, recent);
    else this.opens.delete(opener);
    return decision;
  }

  /** True once per opener and time window: whether a refusal should be announced to the person now. */
  shouldAnnounce(opener: number, now: number = Date.now()): boolean {
    const last = this.announced.get(opener);
    if (last !== undefined && now - last < this.limits.windowMs) return false;
    this.announced.set(opener, now);
    return true;
  }

  /** Forgets an opener that went away. */
  forget(opener: number): void {
    this.opens.delete(opener);
    this.announced.delete(opener);
  }
}

/** The notice shown when requests of a page were refused. */
export function blockedPopupsMessage(origin: string): string {
  return origin ? t('chrome.toast.popupsBlockedFrom', { origin }) : t('chrome.toast.popupsBlocked');
}
