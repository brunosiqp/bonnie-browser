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
  /** The first file of the form. */
  file: ReceivedFile | null;
  /** Every accepted file, in the order of the form. */
  files: ReceivedFile[];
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

/** True when the request is `multipart/form-data` and the multipart reader is available. */
export function isMultipartRequest(request: FastifyRequest): boolean {
  return (request as FastifyRequest & { isMultipart?: () => boolean }).isMultipart?.() === true;
}

/**
 * Reads a `multipart/form-data` request with at most `maxFiles` files (one by
 * default). The files are streamed to `tmpDir`, never held in memory. Files
 * beyond the limit, and files in another field than `fileField`, are skipped.
 */
export async function receiveForm(
  request: FastifyRequest,
  options: { tmpDir: string; maxFileBytes: number; fileField?: string; maxFiles?: number },
): Promise<ReceivedForm> {
  const multipart = request as FastifyRequest & {
    parts: (options: { limits: Record<string, number> }) => AsyncIterable<Part>;
  };
  if (!isMultipartRequest(request)) throw ApiError.badRequest('The request must be multipart/form-data.');
  const maxFiles = Math.max(1, options.maxFiles ?? 1);
  const fields: Record<string, string> = {};
  const files: ReceivedFile[] = [];
  const discard = async (): Promise<void> => {
    await Promise.all(files.map((file) => rm(file.tmpPath, { force: true }).catch(() => undefined)));
  };
  const tooLarge = (): ApiError => new ApiError(413, `The file is larger than the limit of ${options.maxFileBytes} bytes.`);
  try {
    const parts = multipart.parts({
      limits: { fileSize: options.maxFileBytes, files: maxFiles, fields: 20, fieldSize: 64 * 1024 },
    });
    for await (const part of parts) {
      if (part.type === 'file' && part.file) {
        if (files.length >= maxFiles || (options.fileField && part.fieldname !== options.fileField)) {
          part.file.resume();
          continue;
        }
        const tmpPath = path.join(options.tmpDir, randomUUID());
        // Listed before it is written, so a failure half way removes it too.
        const file: ReceivedFile = { tmpPath, filename: part.filename ?? '', mimetype: part.mimetype ?? 'application/octet-stream', size: 0 };
        files.push(file);
        file.size = await writeCapped(part.file, tmpPath, options.maxFileBytes);
        if (part.file.truncated) throw tooLarge();
      } else if (part.type === 'field' && typeof part.value === 'string') {
        fields[part.fieldname] = part.value;
      }
    }
  } catch (error) {
    await discard();
    if (error instanceof ApiError) throw error;
    const { statusCode: status, code } = error as { statusCode?: number; code?: string };
    if (code === 'FST_FILES_LIMIT') throw new ApiError(413, `The form carries more than ${maxFiles} file${maxFiles === 1 ? '' : 's'}.`);
    if (status === 413) throw tooLarge();
    throw ApiError.badRequest('The multipart body could not be read.');
  }
  return { fields, file: files[0] ?? null, files, discard };
}
