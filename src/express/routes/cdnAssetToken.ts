/**
 * Short-lived signed tokens for private CDN assets.
 *
 * WHY
 * ---
 * Private profile assets (`profiles/{userId}/files/**`, `chats/**`, …) are served
 * by an authenticated route, but the browser fetches many of them with
 * `<img src>` / `<a download>` — requests that cannot carry an
 * `Authorization` header. The JWT strategy already accepts `?auth_token=<jwt>`,
 * but minting a URL with the user's full session token in it is a poor trade:
 * it leaks a long-lived credential into referrers, history and logs.
 *
 * So a GraphQL resolver (which knows the caller) can instead mint a token that
 * is scoped to ONE path and expires quickly:
 *
 *     profiles/<userId>/home/docs/note.md?asset_token=<signed>
 *
 * The token signs `{ path, user, expiry }` with an HMAC keyed off the server
 * secret, so it cannot be forged, cannot be replayed against another file, and
 * stops working on its own.
 *
 * This is a capability, not an identity: `cdnAssetAccess.ts` still applies the
 * owner/ADMIN/share rules, and a token only ever grants the one path it names.
 */

import * as crypto from 'crypto';

/** Default lifetime of a minted asset token (seconds). */
export const CDN_ASSET_TOKEN_TTL_SECONDS = 60 * 60;

/** Query parameter that carries the token. */
export const CDN_ASSET_TOKEN_PARAM = 'asset_token';

/**
 * The key a capability token is signed with.
 *
 * An asset token bypasses the owner/ADMIN/share checks, so its key must never
 * fall back to a value that is public in this source tree. R2 carries the other
 * signing convention in this repository (UserAccount.ts, the JWT strategy): when
 * the material is missing, REFUSE rather than substitute. Callers handle it as
 * "no token": `verifyCdnAssetToken` answers invalid, `appendCdnAssetToken`
 * leaves the URL untouched, so the asset is simply not served (fail closed).
 *
 * In practice a normally started server always has SECRET_SAUCE — JWTValidator
 * refuses to start without it outside NODE_ENV=test — and the test environment
 * sets one too (test/setup/testEnvironment.ts).
 */
function signingSecret(): string {
  const secret = process.env.CDN_ASSET_TOKEN_SECRET || process.env.SECRET_SAUCE;
  if (!secret) {
    throw new Error(
      'No CDN asset token signing key: set CDN_ASSET_TOKEN_SECRET (or SECRET_SAUCE).'
    );
  }
  return secret;
}

/**
 * Canonical form of a path for token binding: POSIX separators, no leading or
 * trailing slash, lower-case. Case is folded so a token minted for the canonical
 * spelling cannot be replayed with a case variant, and vice versa.
 */
export function normalizeAssetPath(relativePath: string): string {
  return String(relativePath ?? '')
    .replace(/\\/g, '/')
    // Collapse INTERIOR duplicates too. A stray separator must never be able to
    // make a token disagree with the URL it is attached to: that silently
    // invalidated every explorer link once already (listDirectoryContents built
    // the signed path by joining segments, and the caller's root path was "/",
    // so it signed "profiles/{uid}/home///note.md" while the browser requested
    // "profiles/{uid}/home/note.md").
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function toBase64Url(value: Buffer | string): string {
  // base64url spelled out: this repository's @types/node predates the Buffer
  // 'base64url' encoding, so `.toString('base64url')` would not typecheck.
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromBase64Url(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function sign(body: string): string {
  return toBase64Url(crypto.createHmac('sha256', signingSecret()).update(body).digest());
}

export interface IIssuedCdnAssetToken {
  token: string;
  /** Epoch seconds at which the token stops being accepted. */
  expiresAt: number;
  /** Lifetime in seconds. */
  expiresIn: number;
}

/**
 * Mint a token for one path.
 *
 * `userId` binds the token to a caller; when it is omitted the token is a bearer
 * capability for the path alone (use that only for the owner's own files).
 *
 * THROWS when no signing key is configured (see `signingSecret`): a token signed
 * with a public constant would open every private file. Callers that build a
 * URL should use `appendCdnAssetToken`, which treats that as "no token".
 */
export function issueCdnAssetToken(
  relativePath: string,
  options: { userId?: string; ttlSeconds?: number; now?: number } = {},
): IIssuedCdnAssetToken {
  const ttl = Number.isFinite(options.ttlSeconds) && (options.ttlSeconds as number) > 0
    ? Math.floor(options.ttlSeconds as number)
    : CDN_ASSET_TOKEN_TTL_SECONDS;
  const issuedAt = Math.floor((options.now ?? Date.now()) / 1000);
  const payload = {
    p: normalizeAssetPath(relativePath),
    u: options.userId ? String(options.userId) : '',
    e: issuedAt + ttl,
  };
  const body = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return { token: `${body}.${sign(body)}`, expiresAt: payload.e, expiresIn: ttl };
}

export interface ICdnAssetTokenVerification {
  valid: boolean;
  /** The user the token was minted for, when it carried one. */
  userId?: string;
  reason?: 'malformed' | 'bad-signature' | 'expired' | 'path-mismatch';
}

/**
 * Verify a token against the path it is being used for.
 *
 * Never throws: a malformed token is simply invalid. The path comparison is the
 * security-critical part — a token for file A must not open file B.
 */
export function verifyCdnAssetToken(
  token: string,
  relativePath: string,
  now: number = Date.now(),
): ICdnAssetTokenVerification {
  if (!token || typeof token !== 'string') return { valid: false, reason: 'malformed' };

  const separator = token.lastIndexOf('.');
  if (separator <= 0 || separator === token.length - 1) {
    return { valid: false, reason: 'malformed' };
  }

  const body = token.slice(0, separator);
  const provided = token.slice(separator + 1);

  // No signing key configured -> the token cannot be proved, so it is not valid.
  // This function promises never to throw; "invalid" is also the safe answer.
  let expected: string;
  try {
    expected = sign(body);
  } catch {
    return { valid: false, reason: 'bad-signature' };
  }

  const providedBuffer = Buffer.from(provided, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (
    providedBuffer.length !== expectedBuffer.length
    || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return { valid: false, reason: 'bad-signature' };
  }

  let payload: { p?: string; u?: string; e?: number };
  try {
    payload = JSON.parse(fromBase64Url(body).toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed' };
  }

  if (!payload || typeof payload.p !== 'string' || typeof payload.e !== 'number') {
    return { valid: false, reason: 'malformed' };
  }

  if (payload.e <= Math.floor(now / 1000)) {
    return { valid: false, reason: 'expired' };
  }

  if (payload.p !== normalizeAssetPath(relativePath)) {
    return { valid: false, reason: 'path-mismatch' };
  }

  return { valid: true, userId: payload.u || undefined };
}
