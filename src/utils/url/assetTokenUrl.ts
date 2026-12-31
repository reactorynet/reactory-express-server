/**
 * Append a short-lived signed CDN asset token to a private asset URL.
 *
 * WHY
 * ---
 * Since REACTORY-302016408/20261231/4075309483 the CDN serves nothing private
 * anonymously: profile folders and organisation assets are reachable only by the
 * owner, an ADMIN, a caller the file is shared with, or the holder of a signed
 * asset token for that exact path.
 *
 * A browser loading an `<img src>` or an `<a download>` cannot send an
 * `Authorization` header, so a resolver that mints the URL for a signed-in caller
 * is the one place that CAN prove who is asking. It appends a short-lived token
 * bound to the path — never the caller's session JWT.
 *
 * With no signed-in caller the URL is returned untouched: anonymous asset
 * requests are still refused by the CDN, exactly as they should be.
 */

import logger from '@reactory/server-core/logging';

import {
  CDN_ASSET_TOKEN_PARAM,
  issueCdnAssetToken,
} from '@reactory/server-core/express/routes/cdnAssetToken';

/** A user id that identifies a real, signed-in user (not the anonymous guest). */
function signedInUserId(userId?: string): string | undefined {
  if (!userId) return undefined;
  const value = String(userId);
  if (value === '' || value === '-1' || value.toUpperCase() === 'ANON') return undefined;
  return value;
}

/**
 * Append `asset_token` to `url` for `relativePath`, when the caller is signed in.
 */
export function appendCdnAssetToken(
  url: string,
  relativePath: string,
  options: { userId?: string; ttlSeconds?: number } = {},
): string {
  if (!url || !relativePath) return url;
  const userId = signedInUserId(options?.userId);
  if (!userId) return url;

  let token: string;
  try {
    token = issueCdnAssetToken(relativePath, {
      userId,
      ttlSeconds: options.ttlSeconds,
    }).token;
  } catch (error) {
    // No signing key configured `issueCdnAssetToken` refuses rather than signing
    // with a public constant. Fail CLOSED: hand back the plain URL, which the CDN
    // then refuses. A missing key must not break a listing or a resolver.
    logger.warn('No CDN asset token signing key; issuing an un-tokened URL', {
      path: relativePath,
      error: error?.message,
    });
    return url;
  }

  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${CDN_ASSET_TOKEN_PARAM}=${encodeURIComponent(token)}`;
}

export default appendCdnAssetToken;
