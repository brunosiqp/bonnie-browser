import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SessionEngine } from '../engine/engine.js';
import { ApiError } from '../errors.js';
import type { RecordingRecord, Store } from '../store/store.js';
import { pathExists, removeDir } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { createDefaultVideoEncoder, type EncodedVideo, type VideoEncoder } from './encoder.js';
import { readFrameIndex, SessionRecorder, type FrameFilter } from './recorder.js';

export interface RecordingServiceOptions {
  engine: SessionEngine;
  store: Store;
  encoder?: VideoEncoder;
  frameFilter?: FrameFilter;
}

export interface RecordingView {
  record: RecordingRecord;
  frameCount: number;
  durationMs: number;
  sizeBytes: number;
  active: boolean;
  paused: boolean;
}

export type RecordingArtifact = 'video' | 'timings' | 'console' | 'har';

/** Starts a recorder for every session that asks for one and serves the results. */
export class RecordingService {
  readonly encoder: VideoEncoder;
  private readonly engine: SessionEngine;
  private readonly store: Store;
  private readonly frameFilter?: FrameFilter;
  private readonly recorders = new Map<string, SessionRecorder>();

  constructor(options: RecordingServiceOptions) {
    this.engine = options.engine;
    this.store = options.store;
    this.encoder = options.encoder ?? createDefaultVideoEncoder();
    this.frameFilter = options.frameFilter;
    this.engine.addHooks({
      onConfiguring: async (session) => {
        if (!session.settings.recording || !session.controller) return;
        const recordingId = newId();
        const recorder = new SessionRecorder({
          recordingId,
          sessionId: session.id,
          dir: this.dirFor(session.id, recordingId),
          controller: session.controller,
          frameFilter: this.frameFilter,
        });
        await recorder.start();
        this.recorders.set(session.id, recorder);
        this.store.insertRecording({
          id: recordingId,
          sessionId: session.id,
          isPrimary: true,
          status: 'recording',
          createdAt: new Date().toISOString(),
        });
      },
      onTerminating: async (session) => {
        const recorder = this.recorders.get(session.id);
        if (!recorder) return;
        const stats = await recorder.stop();
        this.recorders.delete(session.id);
        this.store.updateRecording(recorder.id, {
          status: 'completed',
          frameCount: stats.frameCount,
          durationMs: stats.durationMs,
          sizeBytes: stats.sizeBytes,
          endedAt: new Date().toISOString(),
        });
      },
    });
  }

  dirFor(sessionId: string, recordingId: string): string {
    return path.join(this.store.paths.recordings, sessionId, recordingId);
  }

  private requireSession(sessionId: string): void {
    if (!this.store.getSession(sessionId)) throw ApiError.notFound('Session not found.');
  }

  private view(record: RecordingRecord): RecordingView {
    const recorder = this.recorders.get(record.sessionId);
    if (recorder && recorder.id === record.id) {
      const stats = recorder.stats();
      return { record, ...stats, active: true };
    }
    return {
      record,
      frameCount: record.frameCount,
      durationMs: record.durationMs,
      sizeBytes: record.sizeBytes,
      active: false,
      paused: false,
    };
  }

  list(sessionId: string): RecordingView[] {
    this.requireSession(sessionId);
    return this.store.listRecordings(sessionId).map((record) => this.view(record));
  }

  pause(sessionId: string): void {
    this.requireSession(sessionId);
    const recorder = this.recorders.get(sessionId);
    if (!recorder) throw new ApiError(400, 'The session has no active recording.');
    if (recorder.pause()) this.store.updateRecording(recorder.id, { status: 'paused' });
  }

  resume(sessionId: string): void {
    this.requireSession(sessionId);
    const recorder = this.recorders.get(sessionId);
    if (!recorder) throw new ApiError(400, 'The session has no active recording.');
    if (recorder.resume()) this.store.updateRecording(recorder.id, { status: 'recording' });
  }

  private primary(sessionId: string): RecordingRecord {
    this.requireSession(sessionId);
    const records = this.store.listRecordings(sessionId);
    const record = records.find((item) => item.isPrimary) ?? records[0];
    if (!record) throw ApiError.notFound('Recording not found.');
    return record;
  }

  /**
   * Produces a downloadable artifact of the primary recording. The video is
   * encoded on demand; for a running session it covers what was captured so far.
   */
  async fetchPrimary(
    sessionId: string,
    artifact: RecordingArtifact = 'video',
  ): Promise<{ file: string; contentType: string; fileName: string }> {
    const record = this.primary(sessionId);
    const dir = this.dirFor(sessionId, record.id);
    const recorder = this.recorders.get(sessionId);
    const live = recorder && recorder.id === record.id ? recorder : null;

    if (artifact === 'console') {
      const file = path.join(dir, 'console.jsonl');
      if (!(await pathExists(file))) throw ApiError.notFound('The recording has no console log.');
      return { file, contentType: 'application/x-ndjson', fileName: `${sessionId}-console.jsonl` };
    }
    if (artifact === 'har') {
      const file = path.join(dir, 'network.har');
      if (live) {
        await mkdir(dir, { recursive: true });
        await writeFile(file, JSON.stringify(live.har()), 'utf8');
      }
      if (!(await pathExists(file))) throw ApiError.notFound('The recording has no network log.');
      return { file, contentType: 'application/json', fileName: `${sessionId}.har` };
    }

    const { frames, durationMs } = live
      ? await live.snapshot()
      : { frames: await readFrameIndex(dir), durationMs: record.durationMs };
    if (frames.length === 0) throw ApiError.notFound('The recording has no frames yet.');
    const outputDir = path.join(dir, 'export');
    await mkdir(outputDir, { recursive: true });
    const encoded: EncodedVideo = await this.encoder.encode({
      framesDir: path.join(dir, 'frames'),
      frames,
      durationMs,
      outputDir,
      baseName: 'recording',
    });
    if (artifact === 'timings') {
      if (!encoded.timingsFile) throw ApiError.notFound('This recording format carries its own timings.');
      return { file: encoded.timingsFile, contentType: 'application/json', fileName: `${sessionId}-timings.json` };
    }
    return {
      file: encoded.file,
      contentType: encoded.contentType,
      fileName: `${sessionId}.${encoded.extension}`,
    };
  }

  suggestedFileName(sessionId: string): string {
    return `${sessionId}.${this.encoder.name.startsWith('ffmpeg') ? 'mp4' : 'mjpeg'}`;
  }

  /** Deletes a recording by id, or the primary one with the id `primary`. */
  async delete(sessionId: string, recordingId: string): Promise<void> {
    this.requireSession(sessionId);
    const record =
      recordingId === 'primary'
        ? this.primary(sessionId)
        : this.store.listRecordings(sessionId).find((item) => item.id === recordingId);
    if (!record) throw ApiError.notFound('Recording not found.');
    const recorder = this.recorders.get(sessionId);
    if (recorder && recorder.id === record.id) {
      await recorder.stop();
      this.recorders.delete(sessionId);
    }
    await removeDir(this.dirFor(sessionId, record.id));
    this.store.deleteRecording(record.id);
  }
}
