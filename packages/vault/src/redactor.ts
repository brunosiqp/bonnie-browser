import { type SecretScope, replaceAllLiteral, secretPlaceholder } from './secrets.js';

export const REDACTED = '[REDACTED]';

const DEFAULT_SENSITIVE_KEYS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'privatekey',
  'credential',
  'sessionid',
];

const SENSITIVE_QUERY_PARAMS =
  'access_token|refresh_token|id_token|token|api[_-]?key|apikey|key|password|passwd|pwd|secret|client_secret|signature|sig';

const TEXT_PATTERNS: Array<[RegExp, string]> = [
  // "Bearer <token>" and "Basic <base64>" credentials.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${REDACTED}`],
  // user:password@host inside URLs.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:]*:[^\s/?#@]*@/gi, `$1${REDACTED}@`],
  // Sensitive query-string parameters.
  [new RegExp(`([?&](?:${SENSITIVE_QUERY_PARAMS})=)[^&#\\s"']+`, 'gi'), `$1${REDACTED}`],
];

export interface RedactorOptions {
  /** Secrets registered here are masked with their placeholder. */
  scope?: SecretScope;
  /** Extra object keys whose values must always be hidden. */
  sensitiveKeys?: string[];
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Produces log-safe copies of arbitrary values: registered secrets, values
 * under sensitive keys and common credential patterns are masked.
 */
export class Redactor {
  private readonly scope: SecretScope | undefined;
  private readonly extra = new Map<string, string>();
  private readonly sensitiveKeys: string[];

  constructor(options: RedactorOptions = {}) {
    this.scope = options.scope;
    this.sensitiveKeys = [...DEFAULT_SENSITIVE_KEYS, ...(options.sensitiveKeys ?? []).map(normalizeKey)].filter(
      Boolean,
    );
  }

  /** Registers a raw value to mask. `name` is used in the placeholder. */
  addSecret(value: string, name?: string): void {
    if (value.length === 0) return;
    this.extra.set(value, name ? secretPlaceholder(name) : REDACTED);
  }

  isSensitiveKey(key: string): boolean {
    const normalized = normalizeKey(key);
    return this.sensitiveKeys.some((k) => normalized.includes(k));
  }

  redactString(text: string): string {
    let out = replaceAllLiteral(text, this.needles());
    for (const [pattern, replacement] of TEXT_PATTERNS) out = out.replace(pattern, replacement);
    return out;
  }

  /** Returns a deep, redacted copy. The input is never mutated. */
  redact(value: unknown): unknown {
    return this.walk(value, new WeakSet());
  }

  private needles(): Array<[string, string]> {
    const base: Array<[string, string]> = [...this.extra.entries()];
    for (const { name, value } of this.scope?.entries() ?? []) base.push([value, secretPlaceholder(name)]);
    const all = new Map<string, string>();
    for (const [value, replacement] of base) {
      all.set(value, replacement);
      // Also catch the value after the usual transport encodings.
      const variants = [
        encodeURIComponent(value),
        Buffer.from(value, 'utf8').toString('base64'),
        Buffer.from(value, 'utf8').toString('base64url'),
        JSON.stringify(value).slice(1, -1),
      ];
      for (const variant of variants) if (variant && !all.has(variant)) all.set(variant, replacement);
    }
    return [...all.entries()];
  }

  private walk(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return this.redactString(value);
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'bigint') return value.toString();
      if (typeof value === 'function' || typeof value === 'symbol') return undefined;
      return value;
    }
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (value instanceof Date) return new Date(value.getTime());
      if (value instanceof Uint8Array || value instanceof ArrayBuffer) return '[Binary]';
      if (Array.isArray(value)) return value.map((item) => this.walk(item, seen));
      if (value instanceof Set) return [...value].map((item) => this.walk(item, seen));
      if (value instanceof Map) return this.walkEntries([...value.entries()].map(([k, v]) => [String(k), v]), seen);
      if (value instanceof Error) {
        const entries: Array<[string, unknown]> = [
          ['name', value.name],
          ['message', value.message],
        ];
        if (value.stack) entries.push(['stack', value.stack]);
        if (value.cause !== undefined) entries.push(['cause', value.cause]);
        return this.walkEntries([...entries, ...Object.entries(value)], seen);
      }
      return this.walkEntries(Object.entries(value), seen);
    } finally {
      seen.delete(value);
    }
  }

  private walkEntries(entries: Array<[string, unknown]>, seen: WeakSet<object>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      const safeKey = this.redactString(key);
      if (this.isSensitiveKey(key) && item !== null && item !== undefined && item !== '') {
        out[safeKey] = REDACTED;
      } else {
        out[safeKey] = this.walk(item, seen);
      }
    }
    return out;
  }
}
