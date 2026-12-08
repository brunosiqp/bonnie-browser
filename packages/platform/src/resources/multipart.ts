import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyRequest } from 'fastify';
import { ApiError } from '../errors.js';

export interface ReceivedFile {
  /** Temporary location; move it or call `discard`. */
  tmpPath: string;
  filename: string;
  mimetype: string;
  size: number;
}

export interface ReceivedForm {
  fields: Record<string, string>;
  file: ReceivedFile | null;
  discard(): Promise<void>;
}

interface Part {
  type: 'file' | 'field';
  fieldname: string;
  filename?: string;
  mimetype?: string;
  value?: unknown;
  file?: Readable & { truncated?: boolean };
}

/** Copies a stream to a file and fails with 413 once it grows past `maxBytes`. */
export async function writeCapped(source: Readable, target: string, maxBytes: number): Promise<number> {
  let size = 0;
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await pipeline(
      source,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > maxBytes) throw new ApiError(413, `The file is larger than the limit of ${maxBytes} bytes.`);
          yield chunk;
        }
      },
      createWriteStream(target),
    );
  } catch (error) {
    await rm(target, { force: true }).catch(() => undefined);
    throw error;
  }
  return size;
}

/**
 * Reads a `multipart/form-data` request with at most one file. The file is
 * streamed to `tmpDir`, never held in memory.
 */
export async function receiveForm(
  request: FastifyRequest,
  options: { tmpDir: string; maxFileBytes: number; fileField?: string },
): Promise<ReceivedForm> {
  const multipart = request as FastifyRequest & {
    isMultipart?: () => boolean;
    parts: (options: { limits: Record<string, number> }) => AsyncIterable<Part>;
  };
  if (!multipart.isMultipart?.()) throw ApiError.badRequest('The request must be multipart/form-data.');
  const fields: Record<string, string> = {};
  let file: ReceivedFile | null = null;
  const discard = async (): Promise<void> => {
    if (file) await rm(file.tmpPath, { force: true }).catch(() => undefined);
  };
  try {
    const parts = multipart.parts({
      limits: { fileSize: options.maxFileBytes, files: 1, fields: 20, fieldSize: 64 * 1024 },
    });
    for await (const part of parts) {
      if (part.type === 'file' && part.file) {
        if (file || (options.fileField && part.fieldname !== options.fileField)) {
          part.file.resume();
          continue;
        }
        const tmpPath = path.join(options.tmpDir, randomUUID());
        const size = await writeCapped(part.file, tmpPath, options.maxFileBytes);
        file = { tmpPath, filename: part.filename ?? '', mimetype: part.mimetype ?? 'application/octet-stream', size };
        if (part.file.truncated) throw new ApiError(413, `The file is larger than the limit of ${options.maxFileBytes} bytes.`);
      } else if (part.type === 'field' && typeof part.value === 'string') {
        fields[part.fieldname] = part.value;
      }
    }
  } catch (error) {
    await discard();
    if (error instanceof ApiError) throw error;
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) throw new ApiError(413, `The file is larger than the limit of ${options.maxFileBytes} bytes.`);
    throw ApiError.badRequest('The multipart body could not be read.');
  }
  return { fields, file, discard };
}
