/**
 * The mark Windows keeps on a file that came from the internet (the `Zone.Identifier`
 * stream). The shell, Office and script hosts read it and warn or restrict before the file
 * is opened. This module builds its text; writing it to disk is done by the main process.
 */
import { parseUrl } from './urls';

/** The internet zone. Higher numbers are more restrictive. */
export const INTERNET_ZONE = 3;
/** Used when the source cannot be named: the file still counts as coming from the internet. */
export const UNKNOWN_SOURCE = 'about:internet';

function webAddress(input: string | null | undefined): string | null {
  const url = input ? parseUrl(input) : null;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '') return null;
  // Credentials and fragments never go into the mark.
  url.username = '';
  url.password = '';
  url.hash = '';
  return url.href;
}

function webOrigin(input: string | null | undefined): string | null {
  const address = webAddress(input);
  return address ? `${new URL(address).origin}/` : null;
}

/**
 * The address written as the source of a download. A web address is kept without credentials
 * and fragment. A `blob:` or `data:` download is attributed to the origin of the page it came
 * from. Local files, pages of the browser and anything else are never written: the source is
 * then `about:internet`.
 */
export function markSourceUrl(downloadUrl: string | null | undefined, pageUrl?: string | null): string {
  const direct = webAddress(downloadUrl);
  if (direct) return direct;
  const parsed = downloadUrl ? parseUrl(downloadUrl) : null;
  if (parsed?.protocol === 'blob:') return webOrigin(parsed.pathname) ?? webOrigin(pageUrl) ?? UNKNOWN_SOURCE;
  if (parsed?.protocol === 'data:') return webOrigin(pageUrl) ?? UNKNOWN_SOURCE;
  return UNKNOWN_SOURCE;
}

/** The referrer written to the mark, or null when there is none worth writing. */
export function markReferrerUrl(referrer: string | null | undefined): string | null {
  return webAddress(referrer);
}

export interface OriginMark {
  /** Final address of the download, after redirects. */
  url: string | null | undefined;
  /** Address of the page that started it, when known. */
  referrer?: string | null;
}

/** Text of the `Zone.Identifier` stream for a file downloaded from the internet. */
export function zoneIdentifierText(mark: OriginMark): string {
  const lines = ['[ZoneTransfer]', `ZoneId=${INTERNET_ZONE}`];
  const referrer = markReferrerUrl(mark.referrer);
  if (referrer) lines.push(`ReferrerUrl=${referrer}`);
  lines.push(`HostUrl=${markSourceUrl(mark.url, mark.referrer)}`);
  // Parsed addresses carry no line breaks; this keeps the format intact whatever comes in.
  return `${lines.map((line) => line.replace(/[\r\n]+/g, '')).join('\r\n')}\r\n`;
}

/** The zone an existing stream names, or null when it names none. */
export function zoneOf(streamText: string): number | null {
  const match = /^\s*ZoneId\s*=\s*(\d+)\s*$/im.exec(streamText.replace(/^﻿/, ''));
  if (!match) return null;
  const zone = Number(match[1]);
  return Number.isInteger(zone) && zone >= 0 && zone <= 4 ? zone : null;
}

/** True when a file already carries a mark more restrictive than the internet zone, which is then kept. */
export function existingMarkIsStricter(streamText: string | null): boolean {
  const zone = streamText === null ? null : zoneOf(streamText);
  return zone !== null && zone > INTERNET_ZONE;
}
