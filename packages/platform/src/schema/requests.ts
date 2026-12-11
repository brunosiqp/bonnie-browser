import { z } from 'zod';

export const TOKEN_SCOPES = ['live_view_read_only', 'live_view', 'cdp'] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

/**
 * The API key scope that covers what a session token of each scope allows. A
 * key needs it to mint such a token for a session it did not create.
 */
export const TOKEN_SCOPE_ACCESS = {
  live_view_read_only: 'sessions:view',
  live_view: 'sessions:interact',
  cdp: 'sessions:cdp',
} as const satisfies Record<TokenScope, string>;

const csv = z
  .string()
  .optional()
  .transform((value) =>
    value
      ? value
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
      : undefined,
  );

const queryBoolean = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((value) => (value === undefined ? undefined : value === 'true' || value === '1'));

const isoDate = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), { message: 'must be an ISO 8601 timestamp' })
  .transform((value) => new Date(value).toISOString())
  .optional();

export const SessionFilterQuerySchema = z.object({
  tags: csv,
  domains: csv,
  created_from: isoDate,
  created_to: isoDate,
  batch_id: z.string().optional(),
  task_initiated: queryBoolean,
  proxy: queryBoolean,
  extra_stealth: queryBoolean,
  profile_name: z.string().optional(),
});

export const SessionPageQuerySchema = SessionFilterQuerySchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce
    .number()
    .int()
    .refine((value) => [10, 20, 50].includes(value), { message: 'must be one of 10, 20, 50' })
    .default(10),
  sort_by: z.enum(['created_at', 'session_id', 'status', 'duration']).default('created_at'),
  sort_order: z.enum(['asc', 'desc']).default('asc'),
  search: csv,
  status: z.string().optional(),
});

export const SessionHistoryQuerySchema = z.object({
  from_date: isoDate,
  to_date: isoDate,
  granularity: z.enum(['hour', 'day', 'week', 'month']).default('day'),
  metrics: z.union([z.string(), z.array(z.string())]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

export const PutSessionTagsSchema = z.object({
  tags: z.array(z.string().min(1).max(200)).max(100),
});

export const CreateSessionTokensSchema = z.object({
  scopes: z.array(z.enum(TOKEN_SCOPES)).optional(),
  allowed_ips: z.array(z.string()).min(1).max(50).optional(),
  /** Lifetime in seconds. Defaults to 24 hours. */
  expires_in: z.number().int().min(1).max(30 * 24 * 3600).optional(),
  /** The token stops working after its first connection. */
  single_use: z.boolean().optional(),
});

const button = z.enum(['left', 'middle', 'right']).optional();

export const CoordinatesSchema = z.object({ x: z.number(), y: z.number() });

export const MouseButtonSchema = CoordinatesSchema.extend({ button });

export const MouseClickSchema = z
  .object({
    x: z.number().optional(),
    y: z.number().optional(),
    button,
    selector: z.string().min(1).optional(),
    timeout: z.number().min(0).max(120_000).optional(),
    index: z.number().int().min(0).optional(),
  })
  .superRefine((value, ctx) => {
    const hasPoint = value.x !== undefined && value.y !== undefined;
    const hasSelector = value.selector !== undefined;
    if (hasPoint === hasSelector) {
      ctx.addIssue({ code: 'custom', message: 'provide either x and y, or a selector, but not both' });
    }
  });

export const DragDropSchema = z.object({
  startX: z.number(),
  startY: z.number(),
  endX: z.number(),
  endY: z.number(),
  button,
});

export const ScrollSchema = CoordinatesSchema.extend({
  deltaX: z.number().optional(),
  deltaY: z.number(),
  steps: z.number().int().min(1).max(200).optional(),
  useOs: z.boolean().optional(),
});

export const TypeTextSchema = z.object({
  text: z.string(),
  delay: z.number().int().min(0).max(2000).optional(),
});

export const KeyboardShortcutSchema = z.object({
  keys: z.array(z.string().min(1)).min(1).max(8),
  holdTime: z.number().int().min(0).max(10_000).optional(),
});

export const ClipboardSchema = z.object({ text: z.string() });
export const PasteSchema = z.object({ text: z.string() });
export const NavigateSchema = z.object({ url: z.string().min(1) });

export const FetchWebpageSchema = z.object({
  url: z.string().optional(),
  format: z.enum(['html', 'markdown']).optional(),
  wait: z.number().int().min(0).max(60_000).optional(),
  new_page: z.boolean().optional(),
  page_index: z.number().int().min(0).optional(),
  return_partial_on_timeout: z.boolean().optional(),
  options: z.object({ return_partial_on_timeout: z.boolean().optional() }).optional(),
});

export const ToolScreenshotSchema = z.object({
  url: z.string().optional(),
  width: z.number().int().min(100).max(7680).optional(),
  height: z.number().int().min(100).max(4320).optional(),
  image_quality: z.number().int().min(1).max(100).optional(),
  wait: z.number().int().min(0).max(60_000).optional(),
  scroll_all_content: z.boolean().optional(),
  capture_full_height: z.boolean().optional(),
  s3_target_address: z.string().optional(),
});

export const PagePdfSchema = z.object({
  url: z.string().optional(),
  landscape: z.boolean().optional(),
  displayHeaderFooter: z.boolean().optional(),
  printBackground: z.boolean().optional(),
  scale: z.number().min(0.1).max(2).optional(),
  paperWidth: z.number().gt(0).optional(),
  paperHeight: z.number().gt(0).optional(),
  marginTop: z.number().min(0).optional(),
  marginBottom: z.number().min(0).optional(),
  marginLeft: z.number().min(0).optional(),
  marginRight: z.number().min(0).optional(),
  pageRanges: z
    .string()
    .regex(/^\d+(-\d+)?(,\s*\d+(-\d+)?)*$/)
    .optional(),
  headerTemplate: z.string().optional(),
  footerTemplate: z.string().optional(),
  preferCSSPageSize: z.boolean().optional(),
});

export const ToolSessionQuerySchema = z.object({ sessionId: z.string().optional() });

export const ProfileCreateSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, 'may only contain letters, digits, spaces, dots, dashes and underscores'),
  description: z.string().max(2000).optional(),
  source: z.enum(['session']).optional(),
  session_id: z.string().optional(),
  dedicated_sticky_ip: z.boolean().optional(),
});
