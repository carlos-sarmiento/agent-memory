import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Session-bound CSRF tokens for dashboard writes.
 *
 * A token is `v1.<expiry>.<mac>`: the expiry in Unix seconds and
 * HMAC-SHA256(key, [origin, issuer, subject, session, expiry]) in base64url.
 * The key is 32 random bytes held only in memory, so every token dies when the
 * process restarts. A token verifies only against the same origin, issuer,
 * subject, and gateway session it was issued for, so a token from another
 * login session fails even for the same human.
 */
export interface CsrfBinding { origin: string; issuer: string; subject: string; session: string }
export interface CsrfTokens {
  issue(binding: CsrfBinding): { token: string; expires_at: string };
  verify(binding: CsrfBinding, token: string | undefined): boolean;
}

export const CSRF_LIFETIME_MS = 60 * 60 * 1000;
const TOKEN = /^v1\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;

export function createCsrfTokens(options: { key?: Buffer; now?: () => number; lifetimeMs?: number } = {}): CsrfTokens {
  const key = options.key ?? randomBytes(32);
  if (key.length < 32) throw new Error('CSRF key must be at least 32 bytes');
  const now = options.now ?? Date.now;
  const lifetime = options.lifetimeMs ?? CSRF_LIFETIME_MS;
  // A JSON array keeps the bound fields unambiguous whatever characters they contain.
  const mac = (binding: CsrfBinding, expiry: number) => createHmac('sha256', key)
    .update(JSON.stringify([binding.origin, binding.issuer, binding.subject, binding.session, expiry])).digest();
  return {
    issue(binding) {
      const expiry = Math.floor((now() + lifetime) / 1000);
      return { token: `v1.${expiry}.${mac(binding, expiry).toString('base64url')}`, expires_at: new Date(expiry * 1000).toISOString() };
    },
    verify(binding, token) {
      const match = token === undefined ? null : TOKEN.exec(token);
      if (!match) return false;
      const expiry = Number(match[1]);
      if (expiry * 1000 <= now()) return false;
      const supplied = Buffer.from(match[2]!, 'base64url');
      const expected = mac(binding, expiry);
      return supplied.toString('base64url') === match[2] && supplied.length === expected.length && timingSafeEqual(supplied, expected);
    },
  };
}
