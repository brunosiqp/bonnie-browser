import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CdpEvent } from '../engine/cdp-client.js';
import type { BrowserController, PageEntry, ScreencastFrame } from '../engine/controller.js';
import type { FrameIndexEntry } from './encoder.js';

/**
 * Extension point that runs before a frame is written to disk. Return the
 * frame (possibly with replaced image data, e.g. with password fields masked)
 * or `null` to drop it. Frames are not altered by default.
 */
export type FrameFilter = (
  frame: ScreencastFrame,
  context: { sessionId: string; recordingId: string },
) => ScreencastFrame | null | Promise<ScreencastFrame | null>;

export interface RecorderOptions {
  recordingId: string;
  sessionId: string;
  dir: string;
  controller: BrowserController;
  frameFilter?: FrameFilter;
  maxHarEntries?: number;
}

export interface RecorderStats {
  frameCount: number;
  durationMs: number;
  sizeBytes: number;
  paused: boolean;
}

const SENSITIVE_HEADERS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

/** Keeps query parameter names and drops their values. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    if (!url.search) return url.toString();
    const names = [...new URLSearchParams(url.search).keys()];
    url.search = names.length ? `?${names.map((name) => `${encodeURIComponent(name)}=`).join('&')}` : '';
    return url.toString();
  } catch {
    return raw.split('?')[0] ?? raw;
  }
}

function harHeaders(headers: unknown): Array<{ name: string; value: string }> {
  if (!headers || typeof headers !== 'object') return [];
  return Object.entries(headers as Record<string, unknown>)
    .filter(([name]) => !SENSITIVE_HEADERS.has(name.toLowerCase()))
    .map(([name, value]) => ({ name, value: String(value) }));
}

interface HarEntry {
  startedDateTime: string;
  time: number;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  cache: Record<string, never>;
  timings: { send: number; wait: number; receive: number };
  pageref?: string;
  _resourceType?: string;
  _error?: string;
}

interface OpenRequest {
  entry: HarEntry;
  monotonicStart: number;
}

function emptyResponse(): Record<string, unknown> {
  return {
    status: 0,
    statusText: '',
    httpVersion: '',
    headers: [],
    cookies: [],
    content: { size: 0, mimeType: '' },
    redirectURL: '',
    headersSize: -1,
    bodySize: -1,
  };
}

/**
 * Records one session: screencast frames as a JPEG sequence with a timing
 * index, the console log and a basic HAR built from `Network.*` events.
 *
 * Layout of the recording directory:
 * - `frames/000001.jpg ...` and `frames.jsonl` (one `FrameIndexEntry` per line)
 * - `console.jsonl`
 * - `network.har` (written when the recording stops)
 * - `recording.json` (summary, written when the recording stops)
 */
export class SessionRecorder {
  readonly id: string;
  readonly sessionId: string;
  readonly dir: string;
  readonly framesDir: string;

  private readonly controller: BrowserController;
  private readonly frameFilter?: FrameFilter;
  private readonly maxHarEntries: number;
  private readonly frames: FrameIndexEntry[] = [];
  private readonly harEntries: HarEntry[] = [];
  private readonly openRequests = new Map<string, OpenRequest>();
  private writeChain: Promise<void> = Promise.resolve();
  private unsubscribeFrames: (() => void) | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private startedAt = 0;
  private pausedAt: number | null = null;
  private pausedTotalMs = 0;
  private sizeBytes = 0;
  private stopped = false;
  private stoppedAt = 0;

  constructor(options: RecorderOptions) {
    this.id = options.recordingId;
    this.sessionId = options.sessionId;
    this.dir = options.dir;
    this.framesDir = path.join(options.dir, 'frames');
    this.controller = options.controller;
    this.frameFilter = options.frameFilter;
    this.maxHarEntries = options.maxHarEntries ?? 5000;
  }

  get isPaused(): boolean {
    return this.pausedAt !== null;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  async start(): Promise<void> {
    await mkdir(this.framesDir, { recursive: true });
    this.startedAt = Date.now();
    this.unsubscribeEvents = this.controller.onPageEvent((page, event) => this.handlePageEvent(page, event));
    this.unsubscribeFrames = this.controller.subscribeFrames((frame) => this.handleFrame(frame));
  }

  /** Stops capturing frames, console and network until `resume` is called. */
  pause(): boolean {
    if (this.stopped || this.pausedAt !== null) return false;
    this.pausedAt = Date.now();
    this.unsubscribeFrames?.();
    this.unsubscribeFrames = null;
    return true;
  }

  resume(): boolean {
    if (this.stopped || this.pausedAt === null) return false;
    this.pausedTotalMs += Date.now() - this.pausedAt;
    this.pausedAt = null;
    this.unsubscribeFrames = this.controller.subscribeFrames((frame) => this.handleFrame(frame));
    return true;
  }

  private elapsed(at: number): number {
    return Math.max(0, at - this.startedAt - this.pausedTotalMs);
  }

  stats(): RecorderStats {
    const end = this.stopped ? this.stoppedAt : (this.pausedAt ?? Date.now());
    return {
      frameCount: this.frames.length,
      durationMs: this.startedAt ? this.elapsed(end) : 0,
      sizeBytes: this.sizeBytes,
      paused: this.isPaused,
    };
  }

  /** Frames written so far, after pending writes have been flushed. */
  async snapshot(): Promise<{ frames: FrameIndexEntry[]; durationMs: number }> {
    await this.writeChain;
    return { frames: [...this.frames], durationMs: this.stats().durationMs };
  }

  private handleFrame(frame: ScreencastFrame): void {
    if (this.stopped || this.pausedAt !== null) return;
    const offsetMs = this.elapsed(frame.timestamp);
    this.writeChain = this.writeChain
      .then(async () => {
        const filtered = this.frameFilter
          ? await this.frameFilter(frame, { sessionId: this.sessionId, recordingId: this.id })
          : frame;
        if (!filtered || filtered.data.length === 0) return;
        const index = this.frames.length + 1;
        const entry: FrameIndexEntry = { index, file: `${String(index).padStart(6, '0')}.jpg`, offsetMs };
        await writeFile(path.join(this.framesDir, entry.file), filtered.data);
        await appendFile(path.join(this.dir, 'frames.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
        this.frames.push(entry);
        this.sizeBytes += filtered.data.length;
      })
      .catch(() => undefined);
  }

  private log(file: string, record: Record<string, unknown>): void {
    this.writeChain = this.writeChain
      .then(() => appendFile(path.join(this.dir, file), `${JSON.stringify(record)}\n`, 'utf8'))
      .catch(() => undefined);
  }

  private handlePageEvent(page: PageEntry, event: CdpEvent): void {
    if (this.stopped || this.pausedAt !== null) return;
    const params = event.params;
    switch (event.method) {
      case 'Runtime.consoleAPICalled': {
        const args = Array.isArray(params['args']) ? (params['args'] as Array<Record<string, unknown>>) : [];
        this.log('console.jsonl', {
          at: new Date().toISOString(),
          source: 'console',
          level: String(params['type'] ?? 'log'),
          text: args
            .map((arg) => (arg['value'] !== undefined ? String(arg['value']) : String(arg['description'] ?? arg['type'])))
            .join(' '),
          url: page.url,
        });
        break;
      }
      case 'Runtime.exceptionThrown': {
        const details = (params['exceptionDetails'] ?? {}) as Record<string, unknown>;
        const exception = (details['exception'] ?? {}) as Record<string, unknown>;
        this.log('console.jsonl', {
          at: new Date().toISOString(),
          source: 'exception',
          level: 'error',
          text: String(exception['description'] ?? details['text'] ?? 'Uncaught exception'),
          url: page.url,
        });
        break;
      }
      case 'Log.entryAdded': {
        const entry = (params['entry'] ?? {}) as Record<string, unknown>;
        this.log('console.jsonl', {
          at: new Date().toISOString(),
          source: String(entry['source'] ?? 'log'),
          level: String(entry['level'] ?? 'info'),
          text: String(entry['text'] ?? ''),
          url: entry['url'] ? redactUrl(String(entry['url'])) : page.url,
        });
        break;
      }
      case 'Network.requestWillBeSent':
        this.onRequest(page, params);
        break;
      case 'Network.responseReceived': {
        const open = this.openRequests.get(`${page.targetId}:${String(params['requestId'])}`);
        if (open) open.entry.response = this.harResponse(params['response']);
        break;
      }
      case 'Network.loadingFinished': {
        const key = `${page.targetId}:${String(params['requestId'])}`;
        const open = this.openRequests.get(key);
        if (!open) break;
        const size = Number(params['encodedDataLength'] ?? -1);
        open.entry.response['bodySize'] = size;
        (open.entry.response['content'] as Record<string, unknown>)['size'] = Math.max(0, size);
        this.closeRequest(key, open, Number(params['timestamp'] ?? 0));
        break;
      }
      case 'Network.loadingFailed': {
        const key = `${page.targetId}:${String(params['requestId'])}`;
        const open = this.openRequests.get(key);
        if (!open) break;
        open.entry._error = String(params['errorText'] ?? 'failed');
        this.closeRequest(key, open, Number(params['timestamp'] ?? 0));
        break;
      }
      default:
        break;
    }
  }

  private harResponse(raw: unknown): Record<string, unknown> {
    const response = (raw ?? {}) as Record<string, unknown>;
    return {
      status: Number(response['status'] ?? 0),
      statusText: String(response['statusText'] ?? ''),
      httpVersion: String(response['protocol'] ?? ''),
      headers: harHeaders(response['headers']),
      cookies: [],
      content: { size: 0, mimeType: String(response['mimeType'] ?? '') },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    };
  }

  private onRequest(page: PageEntry, params: Record<string, unknown>): void {
    const key = `${page.targetId}:${String(params['requestId'])}`;
    const monotonic = Number(params['timestamp'] ?? 0);
    const previous = this.openRequests.get(key);
    if (previous && params['redirectResponse']) {
      previous.entry.response = this.harResponse(params['redirectResponse']);
      previous.entry.response['redirectURL'] = redactUrl(
        String((params['request'] as Record<string, unknown> | undefined)?.['url'] ?? ''),
      );
      this.closeRequest(key, previous, monotonic);
    }
    const request = (params['request'] ?? {}) as Record<string, unknown>;
    const url = redactUrl(String(request['url'] ?? ''));
    if (url.startsWith('data:')) return;
    const wallTime = Number(params['wallTime'] ?? Date.now() / 1000);
    const entry: HarEntry = {
      startedDateTime: new Date(wallTime * 1000).toISOString(),
      time: -1,
      request: {
        method: String(request['method'] ?? 'GET'),
        url,
        httpVersion: '',
        headers: harHeaders(request['headers']),
        queryString: [],
        cookies: [],
        headersSize: -1,
        bodySize: -1,
      },
      response: emptyResponse(),
      cache: {},
      timings: { send: 0, wait: -1, receive: 0 },
      pageref: page.targetId,
      _resourceType: params['type'] ? String(params['type']).toLowerCase() : undefined,
    };
    this.openRequests.set(key, { entry, monotonicStart: monotonic });
  }

  private closeRequest(key: string, open: OpenRequest, monotonicEnd: number): void {
    this.openRequests.delete(key);
    const elapsed = monotonicEnd > 0 && open.monotonicStart > 0 ? (monotonicEnd - open.monotonicStart) * 1000 : -1;
    open.entry.time = Math.round(elapsed * 100) / 100;
    open.entry.timings.wait = open.entry.time;
    if (this.harEntries.length < this.maxHarEntries) this.harEntries.push(open.entry);
  }

  /** HTTP Archive 1.2 document of what has been observed so far. */
  har(): Record<string, unknown> {
    const pending = [...this.openRequests.values()].map((open) => open.entry);
    return {
      log: {
        version: '1.2',
        creator: { name: 'Bonnie Browser', version: '1.0.0' },
        pages: [],
        entries: [...this.harEntries, ...pending],
      },
    };
  }

  /** Stops capturing and writes the HAR and the summary. Idempotent. */
  async stop(): Promise<RecorderStats> {
    if (this.stopped) return this.stats();
    if (this.pausedAt !== null) {
      this.pausedTotalMs += Date.now() - this.pausedAt;
      this.pausedAt = null;
    }
    this.stoppedAt = Date.now();
    this.stopped = true;
    this.unsubscribeFrames?.();
    this.unsubscribeEvents?.();
    this.unsubscribeFrames = null;
    this.unsubscribeEvents = null;
    await this.writeChain;
    const stats = this.stats();
    await writeFile(path.join(this.dir, 'network.har'), JSON.stringify(this.har()), 'utf8').catch(() => undefined);
    await writeFile(
      path.join(this.dir, 'recording.json'),
      JSON.stringify({
        id: this.id,
        sessionId: this.sessionId,
        startedAt: new Date(this.startedAt).toISOString(),
        endedAt: new Date(this.stoppedAt).toISOString(),
        frameCount: stats.frameCount,
        durationMs: stats.durationMs,
        sizeBytes: stats.sizeBytes,
      }),
      'utf8',
    ).catch(() => undefined);
    return stats;
  }
}

/** Reads the frame index of a finished recording from disk. */
export async function readFrameIndex(dir: string): Promise<FrameIndexEntry[]> {
  const content = await readFile(path.join(dir, 'frames.jsonl'), 'utf8').catch(() => '');
  const frames: FrameIndexEntry[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      frames.push(JSON.parse(line) as FrameIndexEntry);
    } catch {
      // Skip a partially written line.
    }
  }
  return frames;
}
