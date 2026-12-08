export interface SecretDefinition {
  name: string;
  value: string;
  /**
   * Hosts where the secret may be used. A host matches when it equals an
   * entry or is a subdomain of it. When omitted the secret is not bound to
   * any host; an empty list means it can never be resolved.
   */
  domains?: string[];
}

export class SecretAccessError extends Error {
  constructor(
    message: string,
    readonly secretName: string,
  ) {
    super(message);
    this.name = 'SecretAccessError';
  }
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const PLACEHOLDER_PATTERN = /<secret>([^<>]*)<\/secret>/g;

export function secretPlaceholder(name: string): string {
  return `<secret>${name}</secret>`;
}

function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
}

/** True when `host` is `domain` itself or one of its subdomains. */
export function hostMatchesDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  const d = normalizeDomain(domain);
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

/**
 * Holds named secrets so that text shown to automation can carry
 * `<secret>NAME</secret>` placeholders instead of the real values.
 */
export class SecretScope {
  private readonly secrets = new Map<string, { value: string; domains?: string[] }>();

  register(secret: SecretDefinition): void {
    if (!NAME_PATTERN.test(secret.name)) {
      throw new Error('Secret names may only contain letters, digits, "_", "-" and "."');
    }
    if (secret.value.length === 0) throw new Error('Secret value must not be empty');
    const entry: { value: string; domains?: string[] } = { value: secret.value };
    if (secret.domains) entry.domains = secret.domains.map(normalizeDomain).filter(Boolean);
    this.secrets.set(secret.name, entry);
  }

  unregister(name: string): boolean {
    return this.secrets.delete(name);
  }

  has(name: string): boolean {
    return this.secrets.has(name);
  }

  names(): string[] {
    return [...this.secrets.keys()];
  }

  /** Name/value pairs, longest value first. Intended for maskers only. */
  entries(): Array<{ name: string; value: string }> {
    return [...this.secrets.entries()]
      .map(([name, s]) => ({ name, value: s.value }))
      .sort((a, b) => b.value.length - a.value.length);
  }

  /**
   * Replaces every placeholder with its value, provided the host of `url`
   * is allowed for that secret. Throws SecretAccessError otherwise.
   */
  resolve(text: string, url: string): string {
    let host: string | null = null;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      host = null;
    }
    return text.replace(PLACEHOLDER_PATTERN, (_match, rawName: string) => {
      const name = rawName.trim();
      const secret = this.secrets.get(name);
      if (!secret) throw new SecretAccessError(`Unknown secret "${name}"`, name);
      if (secret.domains) {
        const allowed = host !== null && secret.domains.some((d) => hostMatchesDomain(host, d));
        if (!allowed) {
          throw new SecretAccessError(
            `Secret "${name}" is not allowed on ${host ?? 'this destination'}`,
            name,
          );
        }
      }
      return secret.value;
    });
  }

  /** Replaces any occurrence of a registered value with its placeholder. */
  mask(text: string): string {
    return replaceAllLiteral(
      text,
      this.entries().map(({ name, value }) => [value, secretPlaceholder(name)]),
    );
  }
}

/**
 * Replaces literal needles in a single pass (longest match first), so text
 * introduced by one replacement is never rewritten by another.
 */
export function replaceAllLiteral(text: string, pairs: Array<[string, string]>): string {
  const map = new Map<string, string>();
  for (const [needle, replacement] of pairs) if (needle && !map.has(needle)) map.set(needle, replacement);
  if (map.size === 0) return text;
  const alternation = [...map.keys()]
    .sort((a, b) => b.length - a.length)
    .map((needle) => needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return text.replace(new RegExp(alternation, 'g'), (match) => map.get(match) ?? match);
}
