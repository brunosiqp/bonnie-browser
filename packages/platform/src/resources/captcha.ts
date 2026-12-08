import type { ManagedSession } from '../engine/engine.js';
import type { EventBus } from './event-bus.js';

/**
 * Frames that host a human verification challenge. The list only serves to
 * notice that a challenge is on screen.
 */
export const CHALLENGE_FRAME_PATTERNS: readonly RegExp[] = [
  /^https:\/\/[^/]*\/recaptcha\/(api2|enterprise)\/(anchor|bframe)/i,
  /^https:\/\/[^/]*hcaptcha\.com\/captcha\//i,
  /^https:\/\/challenges\.cloudflare\.com\//i,
  /^https:\/\/[^/]*arkoselabs\.com\//i,
  /^https:\/\/[^/]*geetest\.com\//i,
];

export function isChallengeFrame(url: string): boolean {
  return CHALLENGE_FRAME_PATTERNS.some((pattern) => pattern.test(url));
}

export interface PendingChallenge {
  sessionId: string;
  kind: 'captcha';
  /** Page on which the challenge appeared. */
  pageUrl: string;
  frameUrl: string;
  detectedAt: string;
}

/** Name signalled on the event bus when the challenge of a session is over. */
export function challengeResolvedSignal(sessionId: string): string {
  return `captcha.resolved.${sessionId}`;
}

/**
 * Human verification challenges are never solved by the platform. When one
 * shows up the session is flagged as waiting for a person, an
 * `intervention.requested` event goes out, and whoever drives the session is
 * expected to stop until a person completed the challenge in the live view.
 * The flag clears when that person (or the caller) reports it done, or when
 * the page moves on to another document.
 */
export class CaptchaWatch {
  private readonly pendingBySession = new Map<string, PendingChallenge>();

  constructor(private readonly bus: EventBus) {}

  attach(session: ManagedSession): void {
    const controller = session.controller;
    if (!controller) return;
    controller.onPageEvent((page, event) => {
      if (event.method !== 'Page.frameNavigated') return;
      const frame = (event.params['frame'] ?? {}) as { url?: string; parentId?: string };
      const url = frame.url ?? '';
      if (frame.parentId && isChallengeFrame(url)) {
        this.flag(session.id, page.url, url);
      } else if (!frame.parentId && this.pendingBySession.has(session.id)) {
        // The top document changed: the challenge it carried is gone.
        this.resolve(session.id, 'navigated');
      }
    });
  }

  private flag(sessionId: string, pageUrl: string, frameUrl: string): void {
    if (this.pendingBySession.has(sessionId)) return;
    const challenge: PendingChallenge = { sessionId, kind: 'captcha', pageUrl, frameUrl, detectedAt: new Date().toISOString() };
    this.pendingBySession.set(sessionId, challenge);
    this.bus.publish(
      'intervention.requested',
      { session_id: sessionId, kind: 'captcha', page_url: pageUrl, resolved_signal: challengeResolvedSignal(sessionId) },
      { text: `Session ${sessionId} is waiting for a person to complete a verification challenge.` },
    );
  }

  /** The challenge a session is waiting on, if any. Automation should hold while this is set. */
  pending(sessionId: string): PendingChallenge | undefined {
    return this.pendingBySession.get(sessionId);
  }

  list(): PendingChallenge[] {
    return [...this.pendingBySession.values()];
  }

  /** Marks the challenge of a session as done and wakes whoever waits for it. */
  resolve(sessionId: string, reason = 'resolved'): boolean {
    const challenge = this.pendingBySession.get(sessionId);
    if (!challenge) return false;
    this.pendingBySession.delete(sessionId);
    this.bus.signal(challengeResolvedSignal(sessionId), { session_id: sessionId, reason });
    this.bus.publish('intervention.resolved', { session_id: sessionId, kind: 'captcha', reason });
    return true;
  }

  /** Forgets a session that ended. */
  release(sessionId: string): void {
    this.pendingBySession.delete(sessionId);
  }
}
