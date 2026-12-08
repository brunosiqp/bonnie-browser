import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { defineRoute, type RouteDefinition } from '../api/route.js';
import type { SecretStore } from './secret-store.js';

/**
 * Web Bot Auth: requests made by a session are signed with HTTP Message
 * Signatures (RFC 9421) so that sites can tell which agent is calling. The
 * Ed25519 key pair is generated locally; the public half is published as a
 * key directory at `/.well-known/http-message-signatures-directory`.
 *
 * Every signed request carries
 * - `Signature-Agent`: where the key directory lives,
 * - `Signature-Input`: the covered components (`@authority`, `signature-agent`)
 *   and the parameters `created`, `expires`, `keyid`, `alg`, `nonce` and
 *   `tag="web-bot-auth"`,
 * - `Signature`: the Ed25519 signature over the RFC 9421 signature base.
 *
 * For a site on the internet to verify the signature, the directory has to be
 * reachable by it: publish the directory document under a public HTTPS origin
 * and pass that origin as `webBotAuth.signatureAgent`.
 */

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
export const KEY_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const KEY_DIRECTORY_CONTENT_TYPE = 'application/http-message-signatures-directory+json';
const SECRET_ID = 'web-bot-auth:ed25519';
const LABEL = 'sig1';
const COMPONENTS = ['@authority', 'signature-agent'] as const;

export interface WebBotAuthOptions {
  /** Origin that serves the key directory. Defaults to the platform's own URL. */
  signatureAgent?: string;
  /** Validity of each signature in seconds. Defaults to 60. */
  ttlSeconds?: number;
  now?: () => number;
}

export interface PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid?: string;
  use?: string;
  alg?: string;
}

export interface SignedHeaders {
  Signature: string;
  'Signature-Input': string;
  'Signature-Agent': string;
}

/** RFC 7638 thumbprint of an Ed25519 public key. */
export function jwkThumbprint(jwk: Pick<PublicJwk, 'crv' | 'kty' | 'x'>): string {
  return createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest('base64url');
}

/** The `@authority` component: lower-case host, with the port unless it is the scheme's default. */
export function authorityOf(url: string | URL): string {
  const parsed = typeof url === 'string' ? new URL(url) : url;
  return parsed.host.toLowerCase();
}

function signatureBase(authority: string, signatureAgent: string, params: string): string {
  return [`"@authority": ${authority}`, `"signature-agent": ${signatureAgent}`, `"@signature-params": ${params}`].join('\n');
}

export class WebBotAuth {
  private privateKey: KeyObject | null = null;
  private jwk: PublicJwk | null = null;
  private defaultAgent = '';
  private readonly ttlSeconds: number;
  private readonly now: () => number;
  private readonly configuredAgent?: string;

  constructor(
    private readonly secrets: SecretStore,
    options: WebBotAuthOptions = {},
  ) {
    this.configuredAgent = options.signatureAgent?.replace(/\/+$/, '');
    this.ttlSeconds = options.ttlSeconds ?? 60;
    this.now = options.now ?? Date.now;
  }

  /** Loads the signing key, creating it on first use. */
  async init(): Promise<void> {
    if (this.privateKey) return;
    let pem = await this.secrets.get(SECRET_ID);
    if (!pem) {
      pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      await this.secrets.put(SECRET_ID, pem);
    }
    this.privateKey = createPrivateKey(pem);
    const exported = createPublicKey(this.privateKey).export({ format: 'jwk' }) as { x: string };
    const base = { kty: 'OKP', crv: 'Ed25519', x: exported.x } as const;
    this.jwk = { ...base, kid: jwkThumbprint(base), use: 'sig', alg: 'EdDSA' };
  }

  /** Used when no public origin was configured. */
  setDefaultAgent(origin: string): void {
    this.defaultAgent = origin.replace(/\/+$/, '');
  }

  get signatureAgent(): string {
    return this.configuredAgent ?? this.defaultAgent;
  }

  get keyId(): string {
    return this.requireJwk().kid as string;
  }

  private requireJwk(): PublicJwk {
    if (!this.jwk) throw new Error('The signing key is not loaded yet.');
    return this.jwk;
  }

  /** The JWKS document served as the key directory. */
  directory(): { keys: PublicJwk[] } {
    return { keys: [this.requireJwk()] };
  }

  /** Headers to add to a request for `url`. */
  signRequest(url: string | URL): SignedHeaders {
    if (!this.privateKey) throw new Error('The signing key is not loaded yet.');
    const created = Math.floor(this.now() / 1000);
    const agent = `"${this.signatureAgent}"`;
    const params =
      `(${COMPONENTS.map((name) => `"${name}"`).join(' ')})` +
      `;created=${created};expires=${created + this.ttlSeconds};keyid="${this.keyId}";alg="ed25519"` +
      `;nonce="${randomBytes(24).toString('base64url')}";tag="${WEB_BOT_AUTH_TAG}"`;
    const signature = sign(null, Buffer.from(signatureBase(authorityOf(url), agent, params), 'utf8'), this.privateKey);
    return {
      Signature: `${LABEL}=:${signature.toString('base64')}:`,
      'Signature-Input': `${LABEL}=${params}`,
      'Signature-Agent': agent,
    };
  }
}

export interface VerifyRequestOptions {
  /** URL the request was sent to, or its authority (`host[:port]`). */
  url?: string | URL;
  authority?: string;
  /** Header names are matched case-insensitively. */
  headers: Record<string, string | string[] | undefined>;
  /** Candidate keys, e.g. the `keys` of the directory document. */
  keys: PublicJwk[];
  /** Unix seconds. Defaults to the system clock. */
  now?: number;
}

/**
 * Verifies a request signed by `WebBotAuth.signRequest`: the covered
 * components, the key id, the validity window and the Ed25519 signature.
 */
export function verifyRequestSignature(options: VerifyRequestOptions): boolean {
  const header = (name: string): string | undefined => {
    const entry = Object.entries(options.headers).find(([key]) => key.toLowerCase() === name);
    const value = entry?.[1];
    return Array.isArray(value) ? value[0] : value;
  };
  const input = header('signature-input');
  const signature = header('signature');
  const agent = header('signature-agent');
  if (!input || !signature || !agent) return false;

  const inputMatch = /^([a-z0-9_-]+)=(\(([^)]*)\)(;.*)?)$/i.exec(input.trim());
  const signatureMatch = /^([a-z0-9_-]+)=:([A-Za-z0-9+/=]+):$/i.exec(signature.trim());
  if (!inputMatch || !signatureMatch || inputMatch[1] !== signatureMatch[1]) return false;
  const params = inputMatch[2] as string;
  const covered = (inputMatch[3] as string).split(/\s+/).filter(Boolean).map((item) => item.replace(/^"|"$/g, ''));
  if (covered.length !== COMPONENTS.length || COMPONENTS.some((name, index) => covered[index] !== name)) return false;

  const param = (name: string): string | undefined => {
    const match = new RegExp(`;${name}=("([^"]*)"|[^;]+)`).exec(inputMatch[4] ?? '');
    return match ? (match[2] ?? match[1]) : undefined;
  };
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const created = Number(param('created'));
  const expires = Number(param('expires'));
  if (!Number.isFinite(created) || !Number.isFinite(expires)) return false;
  // A minute of clock skew is tolerated on the way in, none on the way out.
  if (created > now + 60 || expires < now) return false;
  if (param('tag') !== WEB_BOT_AUTH_TAG || param('alg') !== 'ed25519') return false;

  const key = options.keys.find((candidate) => (candidate.kid ?? jwkThumbprint(candidate)) === param('keyid'));
  if (!key) return false;
  const authority = options.authority ?? (options.url ? authorityOf(options.url) : '');
  if (!authority) return false;
  try {
    const publicKey = createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x }, format: 'jwk' });
    return verify(
      null,
      Buffer.from(signatureBase(authority.toLowerCase(), agent.trim(), params), 'utf8'),
      publicKey,
      Buffer.from(signatureMatch[2] as string, 'base64'),
    );
  } catch {
    return false;
  }
}

export function webBotAuthRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      path: KEY_DIRECTORY_PATH,
      summary: 'Public keys that verify the request signatures of this agent',
      tag: 'Web Bot Auth',
      auth: 'none',
      response: { contentTypes: [KEY_DIRECTORY_CONTENT_TYPE] },
      handler: async ({ reply }, { resources }) => {
        await resources.webBotAuth.init();
        return reply
          .type(KEY_DIRECTORY_CONTENT_TYPE)
          .header('Cache-Control', 'max-age=3600')
          .send(JSON.stringify(resources.webBotAuth.directory()));
      },
    }),
  ];
}
