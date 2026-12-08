import { NOOP_EVENT_SINK, type EventSink } from '../automation/db.js';
import { newId, nowIso } from '../util/ids.js';

export interface HumanInterventionField {
  name: string;
  label: string;
  description?: string | null;
  required?: boolean | null;
  type?: 'text' | 'number' | 'url' | 'email' | 'password' | null;
  placeholder?: string | null;
  defaultValue?: string | null;
}

export interface HumanInterventionRequest {
  requestId: string;
  sessionId: string;
  message: string;
  inputType: 'text' | 'confirm' | 'fields';
  fields?: HumanInterventionField[];
  createdAt: string;
  /** What asked for help: `agent`, `login` or `task`. */
  source: string;
}

export class InterventionCancelled extends Error {
  constructor(message = 'The request for human intervention was cancelled.') {
    super(message);
    this.name = 'InterventionCancelled';
  }
}

interface Pending {
  request: HumanInterventionRequest;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout | null;
}

/**
 * Human-in-the-loop state per session: open requests for help and the pause
 * flag honoured by the agent between steps.
 */
export class InterventionRegistry {
  private readonly pending = new Map<string, Pending[]>();
  private readonly paused = new Map<string, Array<() => void>>();

  constructor(private readonly events: EventSink = NOOP_EVENT_SINK) {}

  /** Opens a request. The promise settles with the human's response. */
  request(
    sessionId: string,
    input: { message: string; inputType?: 'text' | 'confirm' | 'fields'; fields?: HumanInterventionField[]; source?: string },
    options: { timeoutMs?: number; tags?: string[] } = {},
  ): { request: HumanInterventionRequest; response: Promise<unknown> } {
    const request: HumanInterventionRequest = {
      requestId: newId(),
      sessionId,
      message: input.message,
      inputType: input.inputType ?? (input.fields?.length ? 'fields' : 'text'),
      ...(input.fields?.length ? { fields: input.fields } : {}),
      createdAt: nowIso(),
      source: input.source ?? 'agent',
    };
    let entry!: Pending;
    const response = new Promise<unknown>((resolve, reject) => {
      entry = { request, resolve, reject, timer: null };
    });
    response.catch(() => undefined);
    if (options.timeoutMs !== undefined) {
      entry.timer = setTimeout(() => {
        this.remove(sessionId, request.requestId)?.reject(new InterventionCancelled('Nobody answered the request for human intervention in time.'));
      }, options.timeoutMs);
      entry.timer.unref();
    }
    this.pending.set(sessionId, [...(this.pending.get(sessionId) ?? []), entry]);
    this.events.publish('agent.intervention.requested', {
      session_id: sessionId,
      request_id: request.requestId,
      message: request.message,
      input_type: request.inputType,
      source: request.source,
      tags: options.tags ?? [],
    });
    return { request, response };
  }

  private remove(sessionId: string, requestId: string | undefined): Pending | undefined {
    const list = this.pending.get(sessionId) ?? [];
    const index = requestId ? list.findIndex((item) => item.request.requestId === requestId) : 0;
    const entry = list[index];
    if (!entry) return undefined;
    list.splice(index, 1);
    if (list.length === 0) this.pending.delete(sessionId);
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  }

  /** Answers a request (the oldest one when no id is given). Returns false when there is none. */
  respond(sessionId: string, requestId: string | undefined, response: unknown): boolean {
    const entry = this.remove(sessionId, requestId);
    if (!entry) return false;
    entry.resolve(response);
    return true;
  }

  /** Withdraws a request that is no longer needed, e.g. the login completed. */
  withdraw(sessionId: string, requestId: string): void {
    this.remove(sessionId, requestId)?.reject(new InterventionCancelled());
  }

  list(sessionId?: string): HumanInterventionRequest[] {
    if (sessionId !== undefined) return (this.pending.get(sessionId) ?? []).map((entry) => entry.request);
    return [...this.pending.values()].flat().map((entry) => entry.request);
  }

  // ------------------------------------------------------------------ pause

  pause(sessionId: string): void {
    if (!this.paused.has(sessionId)) this.paused.set(sessionId, []);
  }

  resume(sessionId: string): void {
    const waiters = this.paused.get(sessionId);
    this.paused.delete(sessionId);
    for (const waiter of waiters ?? []) waiter();
  }

  isPaused(sessionId: string): boolean {
    return this.paused.has(sessionId);
  }

  /** Resolves right away unless the session is paused; then when it is resumed. */
  waitWhilePaused(sessionId: string): Promise<void> {
    const waiters = this.paused.get(sessionId);
    if (!waiters) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  }

  /** Drops everything kept for a session that ended. */
  clear(sessionId: string): void {
    for (const entry of this.pending.get(sessionId) ?? []) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new InterventionCancelled('The session ended.'));
    }
    this.pending.delete(sessionId);
    this.resume(sessionId);
  }
}
