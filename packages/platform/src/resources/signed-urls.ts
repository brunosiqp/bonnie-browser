import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived signed tokens for URLs that must work without an API key
 * (direct volume uploads and downloads). The signing key lives only in this
 * process, so every token dies with it.
 */
export class UrlSigner {
  private readonly key = randomBytes(32);
  private readonly used = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  sign(claims: Record<string, unknown>, ttlSeconds: number): string {
    const payload = Buffer.from(
      JSON.stringify({ ...claims, exp: this.now() + ttlSeconds * 1000, jti: randomBytes(12).toString('base64url') }),
    ).toString('base64url');
    return `${payload}.${this.mac(payload)}`;
  }

  /**
   * Returns the claims of a valid, unexpired token. With `consume` the token
   * is single-use: a second verification fails.
   */
  verify(token: string | null | undefined, options: { consume?: boolean } = {}): Record<string, unknown> | null {
    if (!token) return null;
    const dot = token.indexOf('.');
    if (dot < 1) return null;
    const payload = token.slice(0, dot);
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(this.mac(payload));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    let claims: Record<string, unknown>;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
    const now = this.now();
    if (typeof claims['exp'] !== 'number' || claims['exp'] <= now) return null;
    const id = String(claims['jti'] ?? '');
    if (this.used.has(id)) return null;
    if (options.consume) {
      for (const [key, expiry] of this.used) if (expiry <= now) this.used.delete(key);
      this.used.set(id, claims['exp']);
    }
    return claims;
  }

  private mac(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }
}
