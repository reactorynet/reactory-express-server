/**
 * Resolves the principal (who is asking) for workflow access decisions.
 *
 * Memberships are the only authority for client roles. The rules follow the
 * two existing checks that already get this right:
 *
 * - `OrganizationService.hasOrganizationRole`: a membership confers nothing
 *   when `enabled === false`, and ids are compared as strings.
 * - `User.hasRole`: a role held at a wider scope of the same client covers a
 *   narrower one (client-level covers organisation and business unit;
 *   organisation-level covers its business units).
 *
 * Unlike `User.hasRole`, document-level roles are never used for client roles,
 * not even for users with no memberships: that fallback is what made an ADMIN
 * of one client an ADMIN of every client. Only the platform roles (`SYSADMIN`,
 * `SYSTEM`) are read from the user document.
 *
 * Team membership is read from `Team.members`, not `User.teamMemberships`,
 * which can be stale.
 */
import { ObjectId } from 'mongodb';
import Team from '@reactory/server-modules/reactory-core/models/Team';
import { PLATFORM_ROLES } from '@reactory/server-modules/reactory-core/utils/platformRoles';
import type { IWorkflowPrincipal, IWorkflowPrincipalMembership } from './types';

/** Looks up the ids of the teams a user belongs to. */
export type WorkflowTeamLookup = (userId: string) => Promise<string[]>;

export interface IResolveWorkflowPrincipalOptions {
  /** Replaces the `Team.members` query, for tests and for callers that already have the ids. */
  findTeamIds?: WorkflowTeamLookup;
}

/** Normalises an id that may be a string, an ObjectId or a populated document. */
export const idOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const candidate = typeof value === 'object' && (value as { _id?: unknown })._id !== undefined
    ? (value as { _id?: unknown })._id
    : value;
  if (candidate === null || candidate === undefined) return null;
  const text = String(candidate).trim();
  return text.length > 0 ? text : null;
};

/**
 * The user's enabled memberships in one client, as plain values.
 *
 * Mirrors the filter in `OrganizationService.hasOrganizationRole`: the
 * membership must belong to `clientId`, and `enabled === false` excludes it.
 * A membership with no `enabled` flag counts as enabled, as it does there.
 */
export const enabledMembershipsInClient = (
  user: { memberships?: unknown } | null | undefined,
  clientId: string | null,
): IWorkflowPrincipalMembership[] => {
  if (!user || !clientId || !Array.isArray(user.memberships)) return [];

  return (user.memberships as any[])
    .filter((membership) =>
      membership
      && membership.enabled !== false
      && idOf(membership.clientId) === clientId)
    .map((membership) => ({
      clientId,
      organizationId: idOf(membership.organizationId),
      businessUnitId: idOf(membership.businessUnitId),
      roles: Array.isArray(membership.roles)
        ? membership.roles.filter((role: unknown): role is string => typeof role === 'string')
        : [],
    }));
};

/** Whether some membership at exactly this scope holds `role`. */
export const holdsRoleAt = (
  memberships: IWorkflowPrincipalMembership[],
  role: string,
  organizationId: string | null,
  businessUnitId: string | null,
): boolean => memberships.some((membership) =>
  membership.organizationId === organizationId
  && membership.businessUnitId === businessUnitId
  && membership.roles.includes(role));

/**
 * Whether `role` is held at this scope or at a wider scope of the same client,
 * following `User.hasRole`:
 *
 * - at (organisation, business unit) itself;
 * - at (organisation, none) when both are given;
 * - at (none, none), the client level, when either is given.
 *
 * Callers pass memberships that are already limited to one client and to
 * enabled ones (see `enabledMembershipsInClient`).
 */
export const holdsRole = (
  memberships: IWorkflowPrincipalMembership[],
  role: string,
  organizationId: string | null = null,
  businessUnitId: string | null = null,
): boolean => {
  if (holdsRoleAt(memberships, role, organizationId, businessUnitId)) return true;
  if (organizationId && businessUnitId && holdsRoleAt(memberships, role, organizationId, null)) return true;
  if ((organizationId || businessUnitId) && holdsRoleAt(memberships, role, null, null)) return true;
  return false;
};

/** Whether `role` is held at the client level (no organisation, no business unit). */
export const holdsClientRole = (principal: IWorkflowPrincipal, role: string): boolean =>
  holdsRoleAt(principal.memberships, role, null, null);

/** Platform roles carried on the user document. */
export const platformRolesOf = (user: { roles?: unknown } | null | undefined): string[] =>
  Array.isArray(user?.roles)
    ? (user.roles as unknown[]).filter((role): role is string =>
      typeof role === 'string' && PLATFORM_ROLES.includes(role))
    : [];

/**
 * Builds a principal from already-loaded values. Pure: no database access.
 */
export const buildWorkflowPrincipal = (
  user: { _id?: unknown; id?: unknown; memberships?: unknown; roles?: unknown } | null | undefined,
  partner: { _id?: unknown; key?: unknown } | null | undefined,
  teamIds: string[] = [],
): IWorkflowPrincipal => {
  const userId = user ? idOf(user._id ?? user.id) : null;
  const clientId = partner ? idOf(partner._id) : null;
  const clientKey = partner && typeof partner.key === 'string' && partner.key.length > 0
    ? partner.key
    : null;

  if (!userId) {
    return {
      userId: null,
      clientId,
      clientKey,
      memberships: [],
      teamIds: [],
      platformRoles: [],
    };
  }

  return {
    userId,
    clientId,
    clientKey,
    memberships: enabledMembershipsInClient(user, clientId),
    teamIds: Array.from(new Set(teamIds.map((teamId) => idOf(teamId)).filter((teamId): teamId is string => !!teamId))),
    platformRoles: platformRolesOf(user),
  };
};

/** Default team lookup: non-deleted teams whose `members` contain the user. */
export const findTeamIdsForUser: WorkflowTeamLookup = async (userId: string): Promise<string[]> => {
  if (!ObjectId.isValid(userId)) return [];
  const teams: Array<{ _id: unknown }> = await Team.find({
    members: new ObjectId(userId),
    deleted: { $ne: true },
  }).select('_id').lean().then();
  return (teams || []).map((team) => idOf(team._id)).filter((teamId): teamId is string => !!teamId);
};

/**
 * Resolves the principal for the user and client of a Reactory context.
 *
 * When the team lookup fails the principal has no teams, so team grants fail
 * closed; the failure is logged on the context.
 */
export const resolveWorkflowPrincipal = async (
  context: Reactory.Server.IReactoryContext,
  options: IResolveWorkflowPrincipalOptions = {},
): Promise<IWorkflowPrincipal> => {
  const user = (context?.user ?? null) as any;
  const partner = (context?.partner ?? null) as any;
  const principal = buildWorkflowPrincipal(user, partner);
  if (!principal.userId) return principal;

  const findTeamIds = options.findTeamIds ?? findTeamIdsForUser;
  let teamIds: string[] = [];
  try {
    teamIds = await findTeamIds(principal.userId);
  } catch (error) {
    try {
      context?.warn?.(
        `[WorkflowAccess] Team lookup failed for user ${principal.userId}; team grants are ignored for this request`,
        { error: (error as Error)?.message },
      );
    } catch {
      /* logging must never break an access check */
    }
  }

  return buildWorkflowPrincipal(user, partner, teamIds);
};
