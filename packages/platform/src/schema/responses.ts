import { z } from 'zod';
import { TOKEN_SCOPES } from './requests.js';

export const ErrorResponseSchema = z.object({
  error: z.object({ code: z.number().int(), message: z.string() }),
});

export const SuccessResponseSchema = z.object({ data: z.object({ status: z.string() }) });

export const StatusResponseSchema = z.object({ status: z.string() });

export const SessionTokenMetadataSchema = z.object({
  id: z.string(),
  scope: z.enum(TOKEN_SCOPES),
  created_at: z.string(),
  expires_at: z.string(),
  allowed_ips: z.array(z.string()).optional(),
  single_use: z.boolean().optional(),
});

export const SessionTokenSchema = SessionTokenMetadataSchema.extend({ token: z.string(), url: z.string() });

export const SessionCreateResponseSchema = z.object({
  data: z.object({
    id: z.string(),
    cdp_url: z.string(),
    live_view_url: z.string(),
    live_view_read_only_url: z.string().optional(),
    scoped_access_tokens: z.array(SessionTokenSchema).optional(),
  }),
});

export const AsyncSessionCreateResponseSchema = z.object({
  data: z.object({ request_id: z.string(), status: z.literal('pending'), session_id: z.null() }),
});

export const AsyncSessionStatusResponseSchema = z.object({
  data: z.object({
    request_id: z.string(),
    status: z.enum(['pending', 'processing', 'ready', 'completed', 'failed', 'cancelled']),
    created_at: z.string(),
    session: z
      .object({
        session_id: z.string(),
        status: z.string(),
        cdp_url: z.string().optional(),
        live_view_url: z.string().optional(),
        error: z.string().optional(),
        started_at: z.string().optional(),
        completed_at: z.string().optional(),
      })
      .optional(),
    progress: z.object({ current_phase: z.enum(['queued', 'provisioning', 'configuring', 'ready']) }),
  }),
});

export const SessionStatusItemSchema = z.object({
  session_id: z.string(),
  status: z.string(),
  tags: z.array(z.string()).optional(),
  created_at: z.string(),
});

export const SessionListResponseSchema = z.object({
  data: z.object({ count: z.number().int(), items: z.array(SessionStatusItemSchema) }),
});

export const SessionHistoryPageResponseSchema = z.object({
  data: z.object({
    sessions: z.array(z.record(z.string(), z.unknown())),
    total: z.number(),
    page: z.number(),
    total_pages: z.number(),
  }),
});

export const SessionHistoryResponseSchema = z.object({
  data: z.array(z.record(z.string(), z.unknown())),
  summary: z.record(z.string(), z.number()),
  pagination: z.object({
    current_page: z.number().int(),
    total_pages: z.number().int(),
    total_records: z.number().int(),
    has_next: z.boolean(),
    has_prev: z.boolean(),
  }),
});

export const SessionDetailResponseSchema = z.object({
  data: z.object({
    session_id: z.string(),
    team_id: z.string(),
    duration: z.number().int(),
    status: z.string(),
    credits_used: z.number(),
    configuration: z.record(z.string(), z.unknown()),
    proxy_bytes: z.number().int(),
    tokens: z.record(z.string(), z.unknown()),
    steps: z.number().int(),
    tags: z.array(z.string()),
    created_at: z.string(),
  }),
});

export const SessionTagsResponseSchema = z.object({ tags: z.array(z.string()).nullable() });

export const SessionTagsMutationResponseSchema = z.object({ success: z.boolean(), message: z.string().optional() });

export const SessionPagesResponseSchema = z.object({
  data: z.object({
    count: z.number(),
    items: z.array(z.object({ id: z.string(), title: z.string(), url: z.string(), frontend_url: z.string() })),
  }),
});

export const SessionTokensCreateResponseSchema = z.object({
  data: z.object({
    live_view_read_only_url: z.string().optional(),
    live_view_url: z.string().optional(),
    cdp_url: z.string().optional(),
    allowed_ips: z.array(z.string()).optional(),
    tokens: z.array(SessionTokenSchema),
  }),
});

export const SessionTokensListResponseSchema = z.object({
  data: z.object({ tokens: z.array(SessionTokenMetadataSchema) }),
});

export const SessionTokenResponseSchema = z.object({ data: SessionTokenMetadataSchema });

export const ProfileItemSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  source: z.string(),
  session_id: z.string().optional(),
  status: z.string(),
  created_at: z.string(),
});

export const ProfileResponseSchema = z.object({ data: ProfileItemSchema });

export const ProfileListResponseSchema = z.object({
  data: z.object({ count: z.number().int(), items: z.array(ProfileItemSchema) }),
});

export const RecordingItemSchema = z.object({
  id: z.string(),
  is_primary: z.boolean(),
  file_link: z.string(),
  suggested_file_name: z.string(),
  duration: z.string(),
  size: z.number(),
  created_at: z.string(),
});

export const RecordingListResponseSchema = z.object({
  data: z.object({ count: z.number().int(), items: z.array(RecordingItemSchema) }),
});

export const ClipboardResponseSchema = z.object({ data: z.object({ text: z.string() }) });

export const CopyResponseSchema = z.object({ text: z.string() });

export const HealthResponseSchema = z.object({ status: z.literal('ok'), version: z.string() });
