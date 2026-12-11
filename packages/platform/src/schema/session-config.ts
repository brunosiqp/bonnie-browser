import { z } from 'zod';
import { checkNavigationUrl } from '../engine/navigation-policy.js';

/**
 * The single session configuration schema. It is reused by session creation
 * (sync and async) and is meant to be reused by batches, tasks and project
 * defaults. Unknown keys are dropped rather than rejected so that client code
 * written for a newer wire format keeps working.
 */

const toggle = z.object({ active: z.boolean().optional() });

/** Minutes. `-1` disables the limit. Fractions are accepted for short-lived sessions. */
const minutes = z.number().refine((value) => value === -1 || value > 0, {
  message: 'must be a positive number of minutes, or -1 to disable',
});

export const ProxyConfigSchema = z
  .object({
    active: z.boolean().optional(),
    type: z.string().optional(),
    server: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    country_code: z.string().optional(),
    region: z.string().optional(),
    city: z.string().optional(),
  })
  .superRefine((proxy, ctx) => {
    if (proxy.active === false) return;
    if (proxy.active === undefined && proxy.type === undefined && proxy.server === undefined) return;
    if (proxy.type !== undefined && proxy.type !== 'custom') {
      ctx.addIssue({
        code: 'custom',
        path: ['type'],
        message: 'only proxies of type "custom" are available on a self-hosted platform',
      });
      return;
    }
    if (!proxy.server) {
      ctx.addIssue({ code: 'custom', path: ['server'], message: 'server is required for an active proxy' });
      return;
    }
    if (!/^(https?|socks4|socks5):\/\/[^\s/]+$/i.test(proxy.server) && !/^[^\s/:]+:\d+$/.test(proxy.server)) {
      ctx.addIssue({
        code: 'custom',
        path: ['server'],
        message: 'server must look like PROTOCOL://HOST:PORT',
      });
    }
  });

export const SessionSectionSchema = z.object({
  initial_url: z
    .string()
    .url()
    .refine((url) => checkNavigationUrl(url).ok, { message: 'initial_url must be an http, https, data or about:blank address.' })
    .optional(),
  tags: z.array(z.string().min(1).max(200)).max(100).optional(),
  recording: toggle.optional(),
  proxy: ProxyConfigSchema.optional(),
  timeout: z
    .object({
      max_duration: minutes.optional(),
      idle_timeout: minutes.optional(),
    })
    .optional(),
  live_view: z
    .object({
      read_only: z.boolean().optional(),
      one_time_url: z.boolean().optional(),
    })
    .optional(),
  scoped_access: z
    .object({
      active: z.boolean().optional(),
      allowed_ips: z.array(z.string()).min(1).max(50).optional(),
    })
    .optional(),
  domain_allowlist: z.array(z.string()).max(100).optional(),
});

export const BrowserSectionSchema = z.object({
  /** Which registered session driver runs the session. Defaults to the platform default. */
  driver: z.string().min(1).max(40).optional(),
  profile: z
    .object({
      name: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, 'may only contain letters, digits, spaces, dots, dashes and underscores')
        .optional(),
      persist: z.boolean().optional(),
    })
    .optional(),
  adblock: toggle.optional(),
  popup_blocker: toggle.optional(),
  captcha_solver: toggle.optional(),
  headless: toggle.optional(),
  viewport: z
    .object({
      width: z.number().int().min(200).max(7680).optional(),
      height: z.number().int().min(200).max(4320).optional(),
    })
    .optional(),
  fullscreen: toggle.optional(),
  pdf_viewer: toggle.optional(),
  p2p_download: toggle.optional(),
  extensions: z.array(z.string()).optional(),
  volume: z.object({ id: z.string(), read_only: z.boolean().optional() }).optional(),
  disable_web_security: toggle.optional(),
  extra_stealth: toggle.optional(),
  force_popups_as_tabs: toggle.optional(),
  web_bot_auth: toggle.optional(),
  disable_dialogs: toggle.optional(),
  keep_http_cache: toggle.optional(),
  tracing: z
    .object({ active: z.boolean().optional(), snapshots: z.boolean().optional(), sources: z.boolean().optional() })
    .optional(),
  sensitive_data_mask: z
    .object({
      active: z.boolean().optional(),
      custom_selectors: z.array(z.string()).optional(),
      site_selectors: z.record(z.string(), z.array(z.string())).optional(),
      custom_patterns: z.array(z.object({ regex: z.string(), mask: z.string().optional() })).optional(),
    })
    .optional(),
});

export const SessionConfigSchema = z.object({
  session: SessionSectionSchema.optional(),
  browser: BrowserSectionSchema.optional(),
  integrations: z.array(z.record(z.string(), z.unknown())).optional(),
  identities: z.array(z.object({ id: z.string() })).optional(),
  identity_skip_validation: z.boolean().optional(),
  identity_async_auth: z.boolean().optional(),
});

export type SessionConfig = z.infer<typeof SessionConfigSchema>;

export interface PlatformSessionDefaults {
  /** Milliseconds without any connection before a session is stopped. `null` disables. */
  idleTimeoutMs: number | null;
  /** Milliseconds a session may live. `null` disables. */
  maxDurationMs: number | null;
  viewport: { width: number; height: number };
  headless: boolean;
  recording: boolean;
}

export const DEFAULT_SESSION_DEFAULTS: PlatformSessionDefaults = {
  idleTimeoutMs: 5 * 60_000,
  maxDurationMs: 20 * 60_000,
  viewport: { width: 1440, height: 900 },
  headless: false,
  recording: true,
};

/** Session settings with every default applied, in the units the engine works with. */
export interface ResolvedSessionSettings {
  headless: boolean;
  viewport: { width: number; height: number };
  initialUrl: string | null;
  tags: string[];
  recording: boolean;
  proxy: { server: string; username?: string; password?: string } | null;
  idleTimeoutMs: number | null;
  maxDurationMs: number | null;
  liveViewReadOnly: boolean;
  liveViewOneTimeUrl: boolean;
  scopedAccess: boolean;
  scopedAccessAllowedIps: string[] | null;
  profileName: string | null;
  profilePersist: boolean;
  popupBlocker: boolean;
  disableWebSecurity: boolean;
  fullscreen: boolean;
}

function minutesToMs(value: number | undefined, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (value === -1) return null;
  return Math.round(value * 60_000);
}

export function resolveSessionSettings(
  config: SessionConfig,
  defaults: PlatformSessionDefaults = DEFAULT_SESSION_DEFAULTS,
): ResolvedSessionSettings {
  const session = config.session ?? {};
  const browser = config.browser ?? {};
  const proxy = session.proxy;
  const proxyActive = Boolean(proxy && proxy.active !== false && proxy.server);
  return {
    headless: browser.headless?.active ?? defaults.headless,
    viewport: {
      width: browser.viewport?.width ?? defaults.viewport.width,
      height: browser.viewport?.height ?? defaults.viewport.height,
    },
    initialUrl: session.initial_url ?? null,
    tags: [...new Set(session.tags ?? [])],
    recording: session.recording?.active ?? defaults.recording,
    proxy:
      proxyActive && proxy?.server
        ? { server: proxy.server, username: proxy.username, password: proxy.password }
        : null,
    idleTimeoutMs: minutesToMs(session.timeout?.idle_timeout, defaults.idleTimeoutMs),
    maxDurationMs: minutesToMs(session.timeout?.max_duration, defaults.maxDurationMs),
    liveViewReadOnly: session.live_view?.read_only ?? false,
    liveViewOneTimeUrl: session.live_view?.one_time_url ?? false,
    scopedAccess: session.scoped_access?.active ?? false,
    scopedAccessAllowedIps: session.scoped_access?.allowed_ips ?? null,
    profileName: browser.profile?.name ?? null,
    profilePersist: browser.profile?.persist ?? false,
    popupBlocker: browser.popup_blocker?.active ?? true,
    disableWebSecurity: browser.disable_web_security?.active ?? false,
    fullscreen: browser.fullscreen?.active ?? false,
  };
}

/** Copy of a configuration that is safe to persist: secrets are replaced. */
export function redactSessionConfig(config: SessionConfig): Record<string, unknown> {
  const clone = structuredClone(config) as SessionConfig;
  if (clone.session?.proxy?.password) clone.session.proxy.password = '***';
  return clone as Record<string, unknown>;
}
