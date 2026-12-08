import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface FrameIndexEntry {
  index: number;
  /** File name inside the frames directory. */
  file: string;
  /** Milliseconds since the recording started, with paused time removed. */
  offsetMs: number;
}

export interface EncodeInput {
  framesDir: string;
  frames: FrameIndexEntry[];
  durationMs: number;
  outputDir: string;
  baseName: string;
}

export interface EncodedVideo {
  file: string;
  contentType: string;
  extension: string;
  /** Side file with per-frame timings, when the container itself has none. */
  timingsFile?: string;
}

/**
 * Turns a recorded frame sequence into a single downloadable file.
 * Implementations must not modify the frames directory.
 */
export interface VideoEncoder {
  readonly name: string;
  encode(input: EncodeInput): Promise<EncodedVideo>;
}

/** Looks for ffmpeg: `BONNIE_FFMPEG` first, then every directory on `PATH`. */
export function findFfmpeg(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env['BONNIE_FFMPEG'];
  if (explicit) return existsSync(explicit) ? explicit : null;
  const names = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg.cmd', 'ffmpeg.bat'] : ['ffmpeg'];
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir.replace(/^"|"$/g, ''), name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Fallback container that needs no external tool: the JPEG frames are
 * concatenated into one Motion JPEG stream (`.mjpeg`). A raw MJPEG stream has
 * no timestamps, so a JSON side file lists each frame's time offset and byte
 * range; players that ignore it show the frames at a fixed rate.
 */
export class MjpegEncoder implements VideoEncoder {
  readonly name = 'mjpeg';

  async encode(input: EncodeInput): Promise<EncodedVideo> {
    const file = path.join(input.outputDir, `${input.baseName}.mjpeg`);
    const timingsFile = path.join(input.outputDir, `${input.baseName}.timings.json`);
    const out = createWriteStream(file);
    const timings: Array<{ index: number; offsetMs: number; byteOffset: number; byteLength: number }> = [];
    let offset = 0;
    try {
      for (const frame of input.frames) {
        const data = await readFile(path.join(input.framesDir, frame.file)).catch(() => null);
        if (!data) continue;
        if (!out.write(data)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
        timings.push({ index: frame.index, offsetMs: frame.offsetMs, byteOffset: offset, byteLength: data.length });
        offset += data.length;
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        out.once('error', reject);
        out.end(() => resolve());
      });
    }
    await writeFile(
      timingsFile,
      JSON.stringify({ format: 'mjpeg', durationMs: input.durationMs, frames: timings }),
      'utf8',
    );
    return { file, contentType: 'video/x-motion-jpeg', extension: 'mjpeg', timingsFile };
  }
}

/** Encodes to H.264 MP4 with an ffmpeg binary, keeping the real frame timings. */
export class FfmpegEncoder implements VideoEncoder {
  readonly name = 'ffmpeg';

  constructor(private readonly ffmpegPath: string) {}

  async encode(input: EncodeInput): Promise<EncodedVideo> {
    if (input.frames.length === 0) throw new Error('The recording has no frames.');
    const listFile = path.join(input.outputDir, `${input.baseName}.ffconcat`);
    const file = path.join(input.outputDir, `${input.baseName}.mp4`);
    const lines = ['ffconcat version 1.0'];
    input.frames.forEach((frame, position) => {
      const next = input.frames[position + 1];
      const until = next ? next.offsetMs : Math.max(input.durationMs, frame.offsetMs + 40);
      const seconds = Math.max(0.04, (until - frame.offsetMs) / 1000);
      lines.push(`file '${path.join(input.framesDir, frame.file).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
      lines.push(`duration ${seconds.toFixed(3)}`);
    });
    // The concat demuxer ignores the duration of the last entry unless it is repeated.
    const last = input.frames[input.frames.length - 1] as FrameIndexEntry;
    lines.push(`file '${path.join(input.framesDir, last.file).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
    await writeFile(listFile, `${lines.join('\n')}\n`, 'utf8');

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        this.ffmpegPath,
        [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listFile,
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-fps_mode',
          'vfr',
          '-pix_fmt',
          'yuv420p',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-movflags',
          '+faststart',
          file,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`)),
      );
    });
    await stat(file);
    return { file, contentType: 'video/mp4', extension: 'mp4' };
  }
}

/** Tries the preferred encoder and falls back to the dependency-free one. */
export class FallbackEncoder implements VideoEncoder {
  readonly name: string;

  constructor(
    private readonly preferred: VideoEncoder,
    private readonly fallback: VideoEncoder,
  ) {
    this.name = `${preferred.name}+${fallback.name}`;
  }

  async encode(input: EncodeInput): Promise<EncodedVideo> {
    try {
      return await this.preferred.encode(input);
    } catch {
      return this.fallback.encode(input);
    }
  }
}

/**
 * Default encoder: MP4 through ffmpeg when one is found (`BONNIE_FFMPEG` or
 * `PATH`), otherwise the frames are delivered as an `.mjpeg` file plus a JSON
 * file with the frame timings.
 */
export function createDefaultVideoEncoder(env: NodeJS.ProcessEnv = process.env): VideoEncoder {
  const ffmpeg = findFfmpeg(env);
  return ffmpeg ? new FallbackEncoder(new FfmpegEncoder(ffmpeg), new MjpegEncoder()) : new MjpegEncoder();
}
