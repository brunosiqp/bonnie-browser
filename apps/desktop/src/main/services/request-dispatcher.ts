import type {
  BeforeSendResponse,
  CallbackResponse,
  HeadersReceivedResponse,
  OnBeforeRedirectListenerDetails,
  OnBeforeRequestListenerDetails,
  OnBeforeSendHeadersListenerDetails,
  OnCompletedListenerDetails,
  OnErrorOccurredListenerDetails,
  OnHeadersReceivedListenerDetails,
  OnResponseStartedListenerDetails,
  OnSendHeadersListenerDetails,
  WebRequest,
} from 'electron';

/** Time an asynchronous handler has to answer before the request goes on without it. */
export const DEFAULT_HANDLER_TIMEOUT_MS = 2000;

const BLOCKING_EVENTS = ['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived'] as const;
const OBSERVING_EVENTS = ['onSendHeaders', 'onResponseStarted', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'] as const;
const EVENTS = [...BLOCKING_EVENTS, ...OBSERVING_EVENTS] as const;

type BlockingEvent = (typeof BLOCKING_EVENTS)[number];
type ObservingEvent = (typeof OBSERVING_EVENTS)[number];
export type RequestEvent = (typeof EVENTS)[number];

type Answer<T> = T | void | Promise<T | void>;

/**
 * One participant of the request pipeline. Every callback is optional; a handler that returns
 * nothing only observes. Callbacks may be asynchronous in the three events that can change a
 * request; the other events never wait for a handler.
 */
export interface RequestHandler {
  /** Unique within a session. Registering the same id again replaces the earlier handler. */
  id: string;
  /** Higher runs first. Handlers of equal priority run in the order they were registered. */
  priority: number;
  /**
   * URL match patterns (`scheme://host/path`, `*` as wildcard, or `<all_urls>`). Without them
   * the handler sees every request of the session, internal schemes included.
   */
  urls?: readonly string[];
  /** Overrides `DEFAULT_HANDLER_TIMEOUT_MS` for this handler. */
  timeoutMs?: number;
  onBeforeRequest?: (details: OnBeforeRequestListenerDetails) => Answer<CallbackResponse>;
  onBeforeSendHeaders?: (details: OnBeforeSendHeadersListenerDetails) => Answer<BeforeSendResponse>;
  onHeadersReceived?: (details: OnHeadersReceivedListenerDetails) => Answer<HeadersReceivedResponse>;
  onSendHeaders?: (details: OnSendHeadersListenerDetails) => unknown;
  onResponseStarted?: (details: OnResponseStartedListenerDetails) => unknown;
  onBeforeRedirect?: (details: OnBeforeRedirectListenerDetails) => unknown;
  onCompleted?: (details: OnCompletedListenerDetails) => unknown;
  onErrorOccurred?: (details: OnErrorOccurredListenerDetails) => unknown;
}

/** The part of Electron's request interception the dispatcher drives; tests supply a fake. */
export type WebRequestLike = Pick<WebRequest, RequestEvent>;

export interface RequestDispatcherOptions {
  log?: (message: string) => void;
}

interface Slot {
  handler: RequestHandler;
  timeoutMs: number;
  /** Null when the filter installed in Electron already guarantees the match. */
  matches: ((url: string) => boolean) | null;
}

interface Registration {
  handler: RequestHandler;
  order: number;
  filterKey: string;
  matches: (url: string) => boolean;
}

/** Accumulates the answers of the handlers of one request in one blocking event. */
interface Stage<R> {
  readonly url: string;
  call(handler: RequestHandler): Answer<R>;
  /** Takes one answer; true ends the chain. */
  absorb(answer: R): boolean;
  finish(): void;
}

const ALL_URLS = '<all_urls>';
const NO_FILTER = '';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Compiles a URL match pattern. Throws on a pattern that is not `scheme://host/path`. */
export function compileUrlPattern(pattern: string): RegExp {
  if (pattern === ALL_URLS) return /^/;
  const parts = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)$/i.exec(pattern);
  if (!parts) throw new Error(`Invalid URL pattern: ${pattern}`);
  const [, scheme = '', host = '', path = ''] = parts;
  const schemePart = scheme === '*' ? 'https?' : escapeRegExp(scheme);
  let hostPart: string;
  if (host === '*') hostPart = '[^/]*';
  else if (host.startsWith('*.')) hostPart = `(?:[^/]*\\.)?${escapeRegExp(host.slice(2))}(?::\\d+)?`;
  else hostPart = `${escapeRegExp(host)}(?::\\d+)?`;
  const pathPart = path.split('*').map(escapeRegExp).join('.*');
  return new RegExp(`^${schemePart}://${hostPart}${pathPart}$`, 'i');
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** First cancel wins; without one, the first redirect. */
class BeforeRequestStage implements Stage<CallbackResponse> {
  private cancelled = false;
  private redirectURL: string | undefined;

  constructor(
    private readonly details: OnBeforeRequestListenerDetails,
    private readonly callback: (response: CallbackResponse) => void,
  ) {}

  get url(): string {
    return this.details.url;
  }

  call(handler: RequestHandler): Answer<CallbackResponse> {
    return handler.onBeforeRequest!(this.details);
  }

  absorb(answer: CallbackResponse): boolean {
    if (answer.cancel === true) {
      this.cancelled = true;
      return true;
    }
    if (this.redirectURL === undefined && typeof answer.redirectURL === 'string') this.redirectURL = answer.redirectURL;
    return false;
  }

  finish(): void {
    if (this.cancelled) this.callback({ cancel: true });
    else if (this.redirectURL !== undefined) this.callback({ redirectURL: this.redirectURL });
    else this.callback({});
  }
}

/** Each handler sees the headers left by the previous one; a cancel wins. */
class BeforeSendHeadersStage implements Stage<BeforeSendResponse> {
  private cancelled = false;
  private headers: BeforeSendResponse['requestHeaders'];
  private view: OnBeforeSendHeadersListenerDetails;

  constructor(
    private readonly details: OnBeforeSendHeadersListenerDetails,
    private readonly callback: (response: BeforeSendResponse) => void,
  ) {
    this.view = details;
  }

  get url(): string {
    return this.details.url;
  }

  call(handler: RequestHandler): Answer<BeforeSendResponse> {
    return handler.onBeforeSendHeaders!(this.view);
  }

  absorb(answer: BeforeSendResponse): boolean {
    if (answer.cancel === true) {
      this.cancelled = true;
      return true;
    }
    if (isRecord(answer.requestHeaders)) {
      this.headers = answer.requestHeaders;
      // A view over the original details: the fields Electron fills lazily are left untouched.
      this.view = Object.create(this.details, { requestHeaders: { value: this.headers, enumerable: true } }) as OnBeforeSendHeadersListenerDetails;
    }
    return false;
  }

  finish(): void {
    if (this.cancelled) this.callback({ cancel: true });
    else if (this.headers !== undefined) this.callback({ requestHeaders: this.headers });
    else this.callback({});
  }
}

/** Each handler sees the headers and status line left by the previous one; a cancel wins. */
class HeadersReceivedStage implements Stage<HeadersReceivedResponse> {
  private cancelled = false;
  private headers: HeadersReceivedResponse['responseHeaders'];
  private statusLine: string | undefined;
  private view: OnHeadersReceivedListenerDetails;

  constructor(
    private readonly details: OnHeadersReceivedListenerDetails,
    private readonly callback: (response: HeadersReceivedResponse) => void,
  ) {
    this.view = details;
  }

  get url(): string {
    return this.details.url;
  }

  call(handler: RequestHandler): Answer<HeadersReceivedResponse> {
    return handler.onHeadersReceived!(this.view);
  }

  absorb(answer: HeadersReceivedResponse): boolean {
    if (answer.cancel === true) {
      this.cancelled = true;
      return true;
    }
    const headers = isRecord(answer.responseHeaders) ? answer.responseHeaders : undefined;
    const statusLine = typeof answer.statusLine === 'string' ? answer.statusLine : undefined;
    if (headers === undefined && statusLine === undefined) return false;
    if (headers !== undefined) this.headers = headers;
    if (statusLine !== undefined) this.statusLine = statusLine;
    const changed: PropertyDescriptorMap = {};
    if (this.headers !== undefined) changed['responseHeaders'] = { value: this.headers, enumerable: true };
    if (this.statusLine !== undefined) changed['statusLine'] = { value: this.statusLine, enumerable: true };
    this.view = Object.create(this.details, changed) as OnHeadersReceivedListenerDetails;
    return false;
  }

  finish(): void {
    if (this.cancelled) {
      this.callback({ cancel: true });
      return;
    }
    const response: HeadersReceivedResponse = {};
    if (this.headers !== undefined) response.responseHeaders = this.headers;
    if (this.statusLine !== undefined) response.statusLine = this.statusLine;
    this.callback(response);
  }
}

/**
 * The single owner of the request listeners of one session. Electron keeps one listener per
 * event and session, so every module that intercepts requests registers a handler here instead
 * of a listener of its own.
 *
 * A listener is installed in Electron only while some handler wants the event, with the union
 * of the URL patterns of those handlers, so a session pays for nothing it does not use.
 *
 * A handler that throws, rejects or runs out of time is logged and treated as if it had
 * answered nothing: one faulty handler never breaks or stalls a request.
 */
export class RequestDispatcher {
  private readonly registrations = new Map<string, Registration>();
  private readonly slots: Record<RequestEvent, readonly Slot[]>;
  private readonly installed: Record<RequestEvent, string | null>;
  private readonly log: (message: string) => void;
  private nextOrder = 0;

  constructor(
    private readonly webRequest: WebRequestLike,
    options: RequestDispatcherOptions = {},
  ) {
    this.log = options.log ?? ((message) => console.error(message));
    this.slots = Object.fromEntries(EVENTS.map((event) => [event, []])) as unknown as Record<RequestEvent, readonly Slot[]>;
    this.installed = Object.fromEntries(EVENTS.map((event) => [event, null])) as Record<RequestEvent, string | null>;
  }

  /** Adds a handler and returns the function that removes it. */
  register(handler: RequestHandler): () => void {
    const patterns = handler.urls ? [...new Set(handler.urls)].sort() : null;
    let matches: (url: string) => boolean = () => true;
    if (patterns && !patterns.includes(ALL_URLS)) {
      const compiled = patterns.map(compileUrlPattern);
      matches = (url) => compiled.some((pattern) => pattern.test(url));
    }
    const registration: Registration = {
      handler,
      order: this.nextOrder++,
      filterKey: patterns ? patterns.join('\n') : NO_FILTER,
      matches,
    };
    this.registrations.set(handler.id, registration);
    this.rebuild();
    return () => {
      // A handler replaced under the same id is not removed by the function of its predecessor.
      if (this.registrations.get(handler.id) !== registration) return;
      this.registrations.delete(handler.id);
      this.rebuild();
    };
  }

  /** Ids of the registered handlers, in the order they run. */
  handlerIds(): string[] {
    return this.ordered().map((registration) => registration.handler.id);
  }

  private ordered(): Registration[] {
    return [...this.registrations.values()].sort((a, b) => b.handler.priority - a.handler.priority || a.order - b.order);
  }

  /** Recomputes the handler list of every event and installs or removes the Electron listeners to match. */
  private rebuild(): void {
    const ordered = this.ordered();
    for (const event of EVENTS) {
      const wanted = ordered.filter((registration) => typeof registration.handler[event] === 'function');
      let key: string | null = null;
      let urls: string[] | null = null;
      if (wanted.length > 0) {
        if (wanted.some((registration) => registration.filterKey === NO_FILTER)) {
          key = NO_FILTER;
        } else {
          urls = [...new Set(wanted.flatMap((registration) => registration.filterKey.split('\n')))].sort();
          key = urls.join('\n');
        }
      }
      // A dispatch already under way keeps the list it started with.
      this.slots[event] = wanted.map((registration) => ({
        handler: registration.handler,
        timeoutMs: registration.handler.timeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS,
        matches: registration.filterKey === key ? null : registration.matches,
      }));
      if (key === this.installed[event]) continue;
      this.installed[event] = key;
      const target = this.webRequest as unknown as Record<RequestEvent, (...args: unknown[]) => void>;
      if (key === null) target[event](null);
      else if (urls === null) target[event](this.listener(event));
      else target[event]({ urls }, this.listener(event));
    }
  }

  private listener(event: RequestEvent): (details: never, callback: never) => void {
    switch (event) {
      case 'onBeforeRequest':
        return (details: OnBeforeRequestListenerDetails, callback: (response: CallbackResponse) => void) =>
          this.chain(event, this.slots[event], new BeforeRequestStage(details, callback), 0);
      case 'onBeforeSendHeaders':
        return (details: OnBeforeSendHeadersListenerDetails, callback: (response: BeforeSendResponse) => void) =>
          this.chain(event, this.slots[event], new BeforeSendHeadersStage(details, callback), 0);
      case 'onHeadersReceived':
        return (details: OnHeadersReceivedListenerDetails, callback: (response: HeadersReceivedResponse) => void) =>
          this.chain(event, this.slots[event], new HeadersReceivedStage(details, callback), 0);
      default:
        return (details: { url: string }) => this.fanOut(event, details);
    }
  }

  /**
   * Runs the handlers of a blocking event in order. The chain stays synchronous until a handler
   * answers with a promise, so synchronous handlers add no turn of the event loop to a request.
   */
  private chain<R>(event: BlockingEvent, slots: readonly Slot[], stage: Stage<R>, from: number): void {
    for (let index = from; index < slots.length; index++) {
      const slot = slots[index]!;
      if (slot.matches && !slot.matches(stage.url)) continue;
      let answer: Answer<R>;
      try {
        answer = stage.call(slot.handler);
      } catch (error) {
        this.report(slot.handler, event, `threw: ${String(error)}`);
        continue;
      }
      if (isThenable(answer)) {
        void this.settle(slot, event, answer).then((value) => {
          if (isRecord(value) && stage.absorb(value as R)) stage.finish();
          else this.chain(event, slots, stage, index + 1);
        });
        return;
      }
      if (isRecord(answer) && stage.absorb(answer)) break;
    }
    stage.finish();
  }

  /** Waits for an asynchronous answer. Resolves to nothing on rejection or timeout; never rejects. */
  private settle(slot: Slot, event: BlockingEvent, pending: PromiseLike<unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.report(slot.handler, event, `gave no answer in ${slot.timeoutMs} ms; the request went on without it`);
        resolve(undefined);
      }, slot.timeoutMs);
      pending.then(
        (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.report(slot.handler, event, `rejected: ${String(error)}`);
          resolve(undefined);
        },
      );
    });
  }

  private fanOut(event: RequestEvent, details: { url: string }): void {
    for (const slot of this.slots[event]) {
      if (slot.matches && !slot.matches(details.url)) continue;
      try {
        const outcome = (slot.handler[event as ObservingEvent] as (details: unknown) => unknown)(details);
        if (isThenable(outcome)) outcome.then(undefined, (error: unknown) => this.report(slot.handler, event, `rejected: ${String(error)}`));
      } catch (error) {
        this.report(slot.handler, event, `threw: ${String(error)}`);
      }
    }
  }

  private report(handler: RequestHandler, event: RequestEvent, what: string): void {
    try {
      this.log(`request handler ${handler.id} ${event} ${what}`);
    } catch {
      /* a failing log must not reach the request either */
    }
  }
}

const dispatchers = new WeakMap<object, RequestDispatcher>();

/**
 * The dispatcher of a session, created on first use. The options count only on that first
 * call; later callers share the dispatcher as it is.
 */
export function dispatcherFor(session: { readonly webRequest: WebRequestLike }, options?: RequestDispatcherOptions): RequestDispatcher {
  let dispatcher = dispatchers.get(session);
  if (!dispatcher) {
    dispatcher = new RequestDispatcher(session.webRequest, options);
    dispatchers.set(session, dispatcher);
  }
  return dispatcher;
}
