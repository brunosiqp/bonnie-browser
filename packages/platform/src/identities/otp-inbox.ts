import { SsrfError, checkTargetUrl, resolveTarget, safeRequest, type LookupFn, type TargetPolicy } from '../resources/ssrf.js';
import { delay } from '../util/ids.js';

export interface OtpRequest {
  /** Account the code was sent to, usually the login e-mail. */
  account: string;
  /** Codes delivered before this moment are ignored. */
  since: Date;
  timeoutMs: number;
}

/** Source of one-time codes delivered out of band (e-mail, SMS gateway, ...). */
export interface OtpInbox {
  fetchCode(request: OtpRequest): Promise<string>;
}

export interface HttpOtpInboxOptions {
  /** URL to poll. `{account}` is replaced by the URL-encoded account. */
  url: string;
  headers?: Record<string, string>;
  /** Regular expression whose first group (or whole match) is the code. Defaults to a run of 4 to 8 digits. */
  pattern?: string;
  pollIntervalMs?: number;
  fetch?: typeof fetch;
  /** Which addresses the inbox may be on. Defaults to public https targets only. */
  policy?: TargetPolicy;
  /** Name resolution used for the address check. Defaults to the system resolver. */
  lookup?: LookupFn;
}

const STRICT_POLICY: TargetPolicy = { allowPrivateTargets: false };
const MAX_INBOX_BYTES = 1024 * 1024;

/** Checks an inbox URL (its `{account}` placeholder filled in) without resolving names. Throws `SsrfError`. */
export function checkInboxUrl(url: string, policy: TargetPolicy = STRICT_POLICY): void {
  checkTargetUrl(url.replaceAll('{account}', 'account'), policy);
}

const DATE_KEYS = ['receivedAt', 'received_at', 'date', 'createdAt', 'created_at', 'timestamp', 'time'];
const TEXT_KEYS = ['code', 'otp', 'body', 'text', 'snippet', 'subject', 'content', 'html'];

function messagesOf(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    for (const key of ['messages', 'items', 'data', 'emails', 'results']) {
      const value = (payload as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value;
    }
  }
  return null;
}

function timeOf(message: unknown): number | null {
  if (!message || typeof message !== 'object') return null;
  for (const key of DATE_KEYS) {
    const value = (message as Record<string, unknown>)[key];
    if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return Date.parse(value);
  }
  return null;
}

/** Picks the code out of an inbox response. Exported for tests. */
export function findOtpCode(payload: unknown, since: Date, pattern: RegExp): string | null {
  const match = (text: string): string | null => {
    const found = pattern.exec(text);
    return found ? (found[1] ?? found[0]) : null;
  };
  const messages = messagesOf(payload);
  if (!messages) return match(typeof payload === 'string' ? payload : JSON.stringify(payload));
  const fresh = messages
    .map((message, index) => ({ message, index, time: timeOf(message) }))
    // One second of slack covers clocks that round down.
    .filter((entry) => entry.time === null || entry.time >= since.getTime() - 1000)
    .sort((left, right) => (right.time ?? 0) - (left.time ?? 0) || right.index - left.index);
  for (const { message } of fresh) {
    if (typeof message === 'string') {
      const code = match(message);
      if (code) return code;
      continue;
    }
    if (!message || typeof message !== 'object') continue;
    for (const key of TEXT_KEYS) {
      const value = (message as Record<string, unknown>)[key];
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const code = match(String(value));
      if (code) return code;
    }
  }
  return null;
}

/** Generic inbox: polls a URL that returns the messages (JSON or text) of an account. */
export class HttpOtpInbox implements OtpInbox {
  private readonly pattern: RegExp;

  constructor(private readonly options: HttpOtpInboxOptions) {
    this.pattern = new RegExp(options.pattern ?? '(?<!\\d)(\\d{4,8})(?!\\d)');
  }

  /** One poll. The target is checked on every call and redirects are refused. */
  private async poll(url: string): Promise<{ status: number; body: string }> {
    const policy = this.options.policy ?? STRICT_POLICY;
    const headers = this.options.headers ?? {};
    if (this.options.fetch) {
      await resolveTarget(checkTargetUrl(url, policy), policy, this.options.lookup);
      const response = await this.options.fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      return { status: response.status, body: await response.text() };
    }
    const response = await safeRequest(url, {
      method: 'GET',
      headers,
      timeoutMs: 10_000,
      policy,
      lookup: this.options.lookup,
      maxRedirects: 0,
      maxBodyBytes: MAX_INBOX_BYTES,
    });
    return { status: response.status, body: response.body ?? '' };
  }

  async fetchCode(request: OtpRequest): Promise<string> {
    const url = this.options.url.replaceAll('{account}', encodeURIComponent(request.account));
    const deadline = Date.now() + request.timeoutMs;
    let lastError = 'no message with a code arrived';
    for (;;) {
      try {
        const response = await this.poll(url);
        if (response.status >= 200 && response.status <= 299) {
          const raw = response.body;
          let payload: unknown = raw;
          try {
            payload = JSON.parse(raw);
          } catch {
            // Plain text inboxes are searched as they are.
          }
          const code = findOtpCode(payload, request.since, this.pattern);
          if (code) return code;
        } else {
          lastError = `the inbox answered ${response.status}`;
        }
      } catch (error) {
        // A refused address stays refused: there is nothing to wait for.
        if (error instanceof SsrfError) throw new Error(`The inbox address was refused: ${error.message}`);
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() >= deadline) throw new Error(`No one-time code was found in the inbox: ${lastError}.`);
      await delay(this.options.pollIntervalMs ?? 500);
    }
  }
}
