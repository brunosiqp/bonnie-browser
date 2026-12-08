import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { z } from 'zod';
import { RecordingListResponseSchema, SuccessResponseSchema } from '../../schema/responses.js';
import { defineRoute, type RouteDefinition } from '../route.js';

const TAG = 'Session Recordings';

const FetchQuerySchema = z.object({
  /** `video` (default), or one of the side artifacts of the recording. */
  artifact: z.enum(['video', 'timings', 'console', 'har']).optional(),
});

export function recordingRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:session_id/recordings/pause',
      summary: 'Pause the session recording',
      tag: TAG,
      scope: 'recordings:write',
      response: { schema: SuccessResponseSchema },
      handler: ({ params }, context) => {
        context.recordings.pause(params['session_id'] ?? '');
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/sessions/:session_id/recordings/resume',
      summary: 'Resume the session recording',
      tag: TAG,
      scope: 'recordings:write',
      response: { schema: SuccessResponseSchema },
      handler: ({ params }, context) => {
        context.recordings.resume(params['session_id'] ?? '');
        return { data: { status: 'success' } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/recordings',
      summary: 'List the recordings of a session',
      tag: TAG,
      scope: 'recordings:read',
      response: { schema: RecordingListResponseSchema },
      handler: ({ params, baseUrl }, context) => {
        const sessionId = params['session_id'] ?? '';
        const items = context.recordings.list(sessionId).map((view) => ({
          id: view.record.id,
          is_primary: view.record.isPrimary,
          file_link: `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/recordings/primary/fetch`,
          suggested_file_name: context.recordings.suggestedFileName(sessionId),
          // Seconds, as a decimal string.
          duration: (view.durationMs / 1000).toFixed(3),
          size: view.sizeBytes,
          created_at: view.record.createdAt,
          status: view.active ? (view.paused ? 'paused' : 'recording') : view.record.status,
          frame_count: view.frameCount,
        }));
        return { data: { count: items.length, items } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/sessions/:session_id/recordings/primary/fetch',
      summary: 'Download the primary recording',
      tag: TAG,
      scope: 'recordings:read',
      query: FetchQuerySchema,
      response: { contentTypes: ['video/mp4', 'video/x-motion-jpeg'] },
      handler: async ({ params, query, reply }, context) => {
        const result = await context.recordings.fetchPrimary(params['session_id'] ?? '', query.artifact ?? 'video');
        const { size } = await stat(result.file);
        return reply
          .type(result.contentType)
          .header('Content-Length', size)
          .header('Content-Disposition', `attachment; filename="${result.fileName}"`)
          .send(createReadStream(result.file));
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/v1/sessions/:session_id/recordings/:recording_id',
      summary: 'Delete a recording',
      tag: TAG,
      scope: 'recordings:write',
      response: { schema: SuccessResponseSchema },
      handler: async ({ params, key, raw }, context) => {
        await context.recordings.delete(params['session_id'] ?? '', params['recording_id'] ?? '');
        context.store.audit({
          actor: key?.id,
          action: 'recording.delete',
          target: params['session_id'],
          remoteAddress: raw.ip,
        });
        return { data: { status: 'success' } };
      },
    }),
  ];
}
