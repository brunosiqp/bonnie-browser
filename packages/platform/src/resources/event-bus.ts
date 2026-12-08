import { randomBytes } from 'node:crypto';

/** An event published on the platform bus and, when subscribed, delivered to webhooks. */
export interface PlatformEvent {
  /** `evt_<hex>`; stable across webhook retries. */
  id: string;
  type: string;
  created_at: string;
  /** One readable sentence describing what happened. */
  text: string;
  data: Record<string, unknown>;
}

export type PlatformEventListener = (event: PlatformEvent) => void;

/** Event types the platform itself publishes. Other modules may publish more. */
export const KNOWN_EVENT_TYPES = [
  'session.created',
  'session.ready',
  'session.terminated',
  'session.completed',
  'session.failed',
  'session.download.ready',
  'session.recording.ready',
  'batch.completed',
  'batch.failed',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'task.healed',
  'intervention.requested',
  'intervention.resolved',
  'identity.authenticated',
  'identity.authentication_failed',
  'agent_access.requested',
  'agent_access.approved',
  'agent_access.denied',
] as const;

export const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,4}$/;

export function newEventId(): string {
  return `evt_${randomBytes(12).toString('hex')}`;
}

function sentence(type: string, data: Record<string, unknown>): string {
  const pick = (name: string): string | null =>
    typeof data[name] === 'string' || typeof data[name] === 'number' ? String(data[name]) : null;
  const subjectKind = type.split('.')[0] ?? 'event';
  const subjectId = pick(`${subjectKind}_id`) ?? pick('id');
  const action = type.split('.').slice(1).join(' ').replace(/_/g, ' ');
  const subject = `${subjectKind.replace(/_/g, ' ')}${subjectId ? ` ${subjectId}` : ''}`;
  const reason = pick('reason') ?? pick('error');
  const text = `${subject.charAt(0).toUpperCase()}${subject.slice(1)}: ${action}`;
  return reason ? `${text} (${reason}).` : `${text}.`;
}

interface Waiter {
  resolve(data: Record<string, unknown> | null): void;
  timer: NodeJS.Timeout;
}

export interface EventBusOptions {
  /** How long a signal nobody was waiting for is kept for the next waiter. Defaults to 60 s. */
  signalBufferMs?: number;
  now?: () => number;
}

/**
 * In-process event bus (`platform.events`).
 *
 * - `publish` / `subscribe`: notifications fanned out to listeners; the webhook
 *   service is one of them.
 * - `wait` / `signal`: named coordination points. A waiter blocks until someone
 *   signals the same name, which is how a person hands a one-time code to an
 *   agent that is in the middle of a login.
 */
export class EventBus {
  private readonly listeners = new Set<PlatformEventListener>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly buffered = new Map<string, { data: Record<string, unknown>; expiresAt: number }>();
  private readonly signalBufferMs: number;
  private readonly now: () => number;

  constructor(options: EventBusOptions = {}) {
    this.signalBufferMs = options.signalBufferMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  publish(type: string, payload: Record<string, unknown> = {}, options: { text?: string } = {}): PlatformEvent {
    if (!EVENT_TYPE_PATTERN.test(type)) throw new Error(`Invalid event type: ${type}`);
    const event: PlatformEvent = {
      id: newEventId(),
      type,
      created_at: new Date(this.now()).toISOString(),
      text: options.text ?? sentence(type, payload),
      data: payload,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // One faulty listener must not hide the event from the others.
      }
    }
    return event;
  }

  subscribe(listener: PlatformEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Number of callers currently blocked on `name`. */
  waiting(name: string): number {
    return this.waiters.get(name)?.size ?? 0;
  }

  /** Resolves with the signalled data, or `null` when `timeoutMs` elapses first. */
  wait(name: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    const pending = this.buffered.get(name);
    if (pending) {
      this.buffered.delete(name);
      if (pending.expiresAt > this.now()) return Promise.resolve(pending.data);
    }
    return new Promise((resolve) => {
      const set = this.waiters.get(name) ?? new Set<Waiter>();
      this.waiters.set(name, set);
      const waiter: Waiter = {
        resolve: (data) => {
          clearTimeout(waiter.timer);
          resolve(data);
        },
        timer: setTimeout(() => {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(name);
          resolve(null);
        }, timeoutMs),
      };
      set.add(waiter);
    });
  }

  /**
   * Wakes every caller waiting on `name`. With nobody waiting, the data is
   * kept briefly so that a wait issued a moment later still receives it.
   * Returns the number of waiters reached.
   */
  signal(name: string, data: Record<string, unknown>): number {
    const set = this.waiters.get(name);
    if (!set || set.size === 0) {
      this.buffered.set(name, { data, expiresAt: this.now() + this.signalBufferMs });
      if (this.buffered.size > 1000) {
        const now = this.now();
        for (const [key, entry] of this.buffered) if (entry.expiresAt <= now) this.buffered.delete(key);
        // Still crowded: drop the oldest entries first.
        while (this.buffered.size > 1000) this.buffered.delete(this.buffered.keys().next().value as string);
      }
      return 0;
    }
    this.waiters.delete(name);
    for (const waiter of set) waiter.resolve(data);
    return set.size;
  }

  /** Releases every waiter with a timeout result. */
  close(): void {
    for (const set of this.waiters.values()) {
      for (const waiter of set) {
        // Same outcome as a timeout, so callers answer 408.
        waiter.resolve(null);
      }
    }
    this.waiters.clear();
    this.buffered.clear();
    this.listeners.clear();
  }
}
