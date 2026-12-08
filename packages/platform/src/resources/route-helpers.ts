import { z } from 'zod';
import { ApiError } from '../errors.js';

/** `'true'` / `'false'` query flag. */
export const queryFlag = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => (value === undefined ? undefined : value === 'true'));

export const isoDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)), { message: 'must be a date-time' });

export const pageLimit = (max: number, fallback: number) => z.coerce.number().int().min(1).max(max).default(fallback);

/** Answer of a route that exists for compatibility but has no local implementation. */
export function notImplemented(what: string): ApiError {
  return new ApiError(501, `${what} is not implemented on this platform.`);
}

/** Opaque cursor carrying the last item of the previous page. */
export function encodeCursor(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): string | null {
  if (!cursor) return null;
  return Buffer.from(cursor, 'base64url').toString('utf8');
}
