/**
 * Authorisation for a PRIVATE CDN asset.
 *
 * The policy (`cdnAssetPolicy.ts`) says WHICH file the request names and WHO owns
 * the folder it lives in. This module answers the only question that matters
 * once the file is inside a private subtree:
 *
 *   "may THIS caller read THIS file?"
 *
 * The rules, in order — each one is an explicit grant, so the default posture is
 * owner-only:
 *
 *   owner      the caller's id is the user id in `profiles/{userId}/…`, or the
 *              caller is a member of the organisation in `organization/{orgId}/…`
 *   admin      the caller holds ADMIN
 *   share      a file-level ACL explicitly includes the caller (P1: the
 *              `permissions` record on the file, honoured through the share
 *              lookup registered below)
 *   token      the caller presents a valid signed asset token for exactly this
 *              path (minted by GraphQL for an authenticated caller so `<img>`
 *              and download links keep working)
 *
 * Anything else is refused. Anonymous callers — the `anonymous` passport strategy
 * always succeeds, so `req.user` proves nothing — are refused unless they hold a
 * token.
 */

import logger from '@reactory/server-core/logging';

import { isAuthenticatedUser } from './serveArchivedWorkflowLog';
import { ICdnAssetDecision } from './cdnAssetPolicy';
import { verifyCdnAssetToken } from './cdnAssetToken';

export type CdnAssetGrant =
  | 'owner'
  | 'admin'
  | 'organization-member'
  | 'share'
  | 'token';

export interface ICdnAssetAccessDecision {
  allowed: boolean;
  /** HTTP status to answer with when not allowed. */
  status?: 401 | 403 | 404;
  grant?: CdnAssetGrant;
  reason?: string;
}

export interface ICdnShareLookupArgs {
  /** Path relative to the data root (POSIX), as resolved by the policy. */
  relativePath: string;
  /** The caller's user id. */
  userId: string;
  /** Roles the caller holds, for role-based grants on the ACL record. */
  roles: string[];
}

/**
 * "Is this file explicitly shared with this user?"
 *
 * Injected so the CDN route does not depend on the database at import time. The
 * default (below) reads the file ACL from the CoreFile collection; tests set
 * their own with `setCdnShareLookup`.
 */
export type CdnShareLookup = (args: ICdnShareLookupArgs) => Promise<boolean>;

let shareLookupOverride: CdnShareLookup | null = null;
let defaultLookupCache: CdnShareLookup | null = null;

/** Register (or clear) the share lookup. Pass null to restore the default. */
export function setCdnShareLookup(lookup: CdnShareLookup | null): void {
  shareLookupOverride = lookup;
}

/** True when a test/boot-time override has been registered. */
export function hasCdnShareLookupOverride(): boolean {
  return shareLookupOverride !== null;
}

function defaultShareLookup(): CdnShareLookup {
  if (defaultLookupCache) return defaultLookupCache;

  defaultLookupCache = async (args: ICdnShareLookupArgs): Promise<boolean> => {
    try {
      // Required lazily: the model layer pulls in mongoose, which the CDN route
      // should not need merely to be imported.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { isFileSharedWith } = require('@reactory/server-modules/reactory-core/services/FileAccessControl');
      return await isFileSharedWith(args);
    } catch (error) {
      // Fail closed: if the ACL cannot be consulted, the file is not shared.
      logger.warn('Could not resolve a CDN file share; refusing', {
        path: args.relativePath,
        error: error?.message,
      });
      return false;
    }
  };

  return defaultLookupCache;
}

async function isSharedWithCaller(args: ICdnShareLookupArgs): Promise<boolean> {
  const lookup = shareLookupOverride ?? defaultShareLookup();
  try {
    return (await lookup(args)) === true;
  } catch (error) {
    logger.warn('CDN share lookup failed; refusing', {
      path: args.relativePath,
      error: error?.message,
    });
    return false;
  }
}

/**
 * String form of a user / organisation reference.
 *
 * A reference reaches this module in four shapes: an ObjectId, a hex string, a
 * populated mongoose document (id on `_id`, virtual `id`), or a plain stub that
 * carries `id`. The old body did `candidate.toString()` on whatever it found,
 * so a plain `{ id: 'abc' }` object stringified to "[object Object]" and matched
 * nobody — an owner could be refused their own file just because the caller
 * object was not a document.
 */
function idOf(value: any): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value._id !== undefined && value._id !== null) return idOf(value._id);
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number') return value === -1 ? undefined : String(value);
  if (typeof value.toHexString === 'function') return value.toHexString();
  if (typeof value.id === 'string' && value.id.length > 0) return value.id;
  return undefined;
}

/** Roles on a Reactory user document, or on the stubbed user in tests. */
function rolesOf(user: any): string[] {
  const roles: string[] = [];
  if (Array.isArray(user?.roles)) roles.push(...user.roles.map((role: any) => String(role)));
  if (typeof user?.hasRole === 'function') {
    for (const role of ['ADMIN', 'DEVELOPER', 'USER', 'ANON']) {
      try {
        if (user.hasRole(role) === true && !roles.includes(role)) roles.push(role);
      } catch {
        // A stub that throws is simply not holding the role.
      }
    }
  }
  return roles;
}

function isAdmin(user: any, roles: string[]): boolean {
  if (roles.includes('ADMIN')) return true;
  if (typeof user?.hasRole === 'function') {
    try {
      return user.hasRole('ADMIN') === true;
    } catch {
      return false;
    }
  }
  return false;
}

function isOrganizationMember(user: any, organizationId: string): boolean {
  const memberships = Array.isArray(user?.memberships) ? user.memberships : [];
  return memberships.some(
    (membership: any) =>
      idOf(membership?.organizationId) === organizationId
      || idOf(membership?.organization) === organizationId,
  );
}

export interface ICdnAssetAccessInput {
  decision: ICdnAssetDecision;
  user?: any;
  /** Raw value of the `asset_token` query parameter, when present. */
  token?: string;
}

/**
 * Decide whether this caller may read the private file the request names.
 */
export async function authorizeCdnAssetRequest(
  input: ICdnAssetAccessInput,
): Promise<ICdnAssetAccessDecision> {
  const { decision, user } = input;

  if (decision.kind !== 'private' || !decision.relativePath) {
    // Not a private asset: nothing to authorise here.
    return { allowed: false, status: 404, reason: 'not-private' };
  }

  const authenticated = isAuthenticatedUser(user);
  const callerId = authenticated ? idOf(user) : undefined;
  const roles = authenticated ? rolesOf(user) : [];
  // A signed token is a capability for exactly this path. It is checked first so
  // that an `<img src>`-style request without a session still works. A token is
  // a capability, not an identity: it is signed, short-lived and bound to ONE
  // path, so whoever presents it is entitled to that path — which is the whole
  // point, because `<img src>` and `<a download>` cannot send a bearer header.
  // (`payload.u` records who it was minted for, for audit only.)
  //
  // CodeQL js/user-controlled-bypass (alert 669) is a FALSE POSITIVE here.
  // `input.token` is a capability and its presence grants nothing — it only
  // gates an ATTEMPT to verify. The grant is the nested `verification.valid`.
  // That value is computed by verifyCdnAssetToken() in cdnAssetToken.ts:
  // HMAC-SHA256 over the token body with a server-held key
  // (CDN_ASSET_TOKEN_SECRET || SECRET_SAUCE), compared with
  // crypto.timingSafeEqual after a length check, refused when expired, and
  // bound to decision.relativePath — the signed payload's path must equal the
  // requested one. When no key is configured it fails closed (invalid, and
  // issueCdnAssetToken throws rather than signing with a public constant).
  // The permission therefore rests on server-controlled secret material, which
  // is the signed-value mitigation this rule's own guidance prescribes; the
  // query cannot follow the validity boolean across the module boundary.
  //
  // codeql[js/user-controlled-bypass]
  if (input.token) {
    const verification = verifyCdnAssetToken(input.token, decision.relativePath);
    if (verification.valid) return { allowed: true, grant: 'token' };
  }

  if (!authenticated || !callerId) {
    return { allowed: false, status: 401, reason: 'authentication-required' };
  }

  if (isAdmin(user, roles)) return { allowed: true, grant: 'admin' };

  const owner = decision.owner;
  if (owner?.kind === 'user') {
    if (owner.id.toLowerCase() === callerId.toLowerCase()) {
      return { allowed: true, grant: 'owner' };
    }
  } else if (owner?.kind === 'organization') {
    if (isOrganizationMember(user, owner.id)) {
      return { allowed: true, grant: 'organization-member' };
    }
  }

  // Explicit file-level share. Default posture stays owner-only: a share is a
  // deliberate, revocable grant on one file.
  if (await isSharedWithCaller({ relativePath: decision.relativePath, userId: callerId, roles })) {
    return { allowed: true, grant: 'share' };
  }

  return { allowed: false, status: 404, reason: 'not-owner' };
}

export default authorizeCdnAssetRequest;
