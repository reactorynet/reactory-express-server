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
 * Where the user belongs is read from more than memberships:
 *
 * - Teams from `Team.members`, not `User.teamMemberships`, which can be stale.
 * - Business units from enabled memberships and from `BusinessUnit.members`:
 *   the admin action that adds a user to a unit writes only that list. That
 *   list has no client, so a unit found there counts in every client the user
 *   acts in; the workflow's `clients` boundary is what limits it.
 *
 * A failed team or business unit lookup grants nothing from that source.
 */
import { ObjectId } from 'mongodb';
import Team from '@reactory/server-modules/reactory-core/models/Team';
import BusinessUnit from '@reactory/server-modules/reactory-core/models/BusinessUnit';
import { PLATFORM_ROLES } from '@reactory/server-modules/reactory-core/utils/platformRoles';
import type {
  IWorkflowPrincipal,
  IWorkflowPrincipalBusinessUnit,
  IWorkflowPrincipalMembership,
} from './types';

/** Looks up the ids of the teams a user belongs to. */
export type WorkflowTeamLookup = (userId: string) => Promise<string[]>;

/** Looks up the business units whose `members` list the user. */
export type WorkflowBusinessUnitLookup = (userId: string) => Promise<IWorkflowPrincipalBusinessUnit[]>;

/** Looks up the organisation of each business unit id (null: not found). */
export type WorkflowBusinessUnitOrganizationLookup = (
  businessUnitIds: string[],
) => Promise<Record<string, string | null>>;

export interface IResolveWorkflowPrincipalOptions {
  /** Replaces the `Team.members` query, for tests and for callers that already have the ids. */
  findTeamIds?: WorkflowTeamLookup;
  /** Replaces the `BusinessUnit.members` query. */
  findBusinessUnits?: WorkflowBusinessUnitLookup;
}

export interface IWorkflowPrincipalExtras {
  /** Team ids, from `Team.members`. */
  teamIds?: string[];
  /** Business units whose `members` list the user, with their organisation. */
  businessUnits?: IWorkflowPrincipalBusinessUnit[];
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

/**
 * The business units the user belongs to, one entry per unit.
 *
 * Units from `BusinessUnit.members` carry the unit document's organisation,
 * which wins over the organisation written on a membership; a membership
 * fills it in when the document's is unknown.
 */
export const mergeBusinessUnits = (
  memberships: IWorkflowPrincipalMembership[],
  listed: IWorkflowPrincipalBusinessUnit[] = [],
): IWorkflowPrincipalBusinessUnit[] => {
  const units = new Map<string, IWorkflowPrincipalBusinessUnit>();

  listed.forEach((unit) => {
    const businessUnitId = idOf(unit?.businessUnitId);
    if (!businessUnitId) return;
    const organizationId = idOf(unit.organizationId);
    const known = units.get(businessUnitId);
    units.set(businessUnitId, { businessUnitId, organizationId: known?.organizationId ?? organizationId });
  });

  memberships.forEach((membership) => {
    if (!membership.businessUnitId) return;
    const known = units.get(membership.businessUnitId);
    units.set(membership.businessUnitId, {
      businessUnitId: membership.businessUnitId,
      organizationId: known?.organizationId ?? membership.organizationId,
    });
  });

  return Array.from(units.values());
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
 * as `User.hasRole(clientId, role, organizationId, businessUnitId)` answers it:
 *
 * - at the business unit itself (matched by unit id, which is unique);
 * - at the organisation, with no business unit;
 * - at the client level, with neither.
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
  if (businessUnitId && memberships.some((membership) =>
    membership.businessUnitId === businessUnitId && membership.roles.includes(role))) return true;
  if (organizationId && holdsRoleAt(memberships, role, organizationId, null)) return true;
  return holdsRoleAt(memberships, role, null, null);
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
  extras: IWorkflowPrincipalExtras = {},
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
      businessUnits: [],
      teamIds: [],
      platformRoles: [],
    };
  }

  const memberships = enabledMembershipsInClient(user, clientId);
  const teamIds = (extras.teamIds || []).map((teamId) => idOf(teamId)).filter((teamId): teamId is string => !!teamId);

  return {
    userId,
    clientId,
    clientKey,
    memberships,
    businessUnits: mergeBusinessUnits(memberships, extras.businessUnits || []),
    teamIds: Array.from(new Set(teamIds)),
    platformRoles: platformRolesOf(user),
  };
};

// ── database lookups ────────────────────────────────────────────────────────

/** Default team lookup: non-deleted teams whose `members` contain the user. */
export const findTeamIdsForUser: WorkflowTeamLookup = async (userId: string): Promise<string[]> => {
  if (!ObjectId.isValid(userId)) return [];
  const teams: Array<{ _id: unknown }> = await Team.find({
    members: new ObjectId(userId),
    deleted: { $ne: true },
  }).select('_id').lean().then();
  return (teams || []).map((team) => idOf(team._id)).filter((teamId): teamId is string => !!teamId);
};

/** Default business unit lookup: non-deleted units whose `members` contain the user. */
export const findBusinessUnitsForUser: WorkflowBusinessUnitLookup = async (
  userId: string,
): Promise<IWorkflowPrincipalBusinessUnit[]> => {
  if (!ObjectId.isValid(userId)) return [];
  const units: Array<{ _id: unknown; organization?: unknown }> = await BusinessUnit.find({
    members: new ObjectId(userId),
    deleted: { $ne: true },
  }).select('_id organization').lean().then();
  return (units || [])
    .map((unit) => ({ businessUnitId: idOf(unit._id), organizationId: idOf(unit.organization) }))
    .filter((unit): unit is IWorkflowPrincipalBusinessUnit => !!unit.businessUnitId);
};

/**
 * Default lookup of the organisation of business units, for units named by a
 * resource that the principal does not belong to. Deleted or missing units
 * map to null.
 */
export const findBusinessUnitOrganizations: WorkflowBusinessUnitOrganizationLookup = async (
  businessUnitIds: string[],
): Promise<Record<string, string | null>> => {
  const result: Record<string, string | null> = {};
  const valid = businessUnitIds.filter((businessUnitId) => {
    result[businessUnitId] = null;
    return ObjectId.isValid(businessUnitId);
  });
  if (valid.length === 0) return result;

  const units: Array<{ _id: unknown; organization?: unknown }> = await BusinessUnit.find({
    _id: { $in: valid.map((businessUnitId) => new ObjectId(businessUnitId)) },
    deleted: { $ne: true },
  }).select('_id organization').lean().then();
  (units || []).forEach((unit) => {
    const businessUnitId = idOf(unit._id);
    if (businessUnitId) result[businessUnitId] = idOf(unit.organization);
  });
  return result;
};

const warnOnContext = (context: Reactory.Server.IReactoryContext, message: string, error: unknown): void => {
  try {
    context?.warn?.(message, { error: (error as Error)?.message });
  } catch {
    /* logging must never break an access check */
  }
};

/**
 * Resolves the principal for the user and client of a Reactory context.
 *
 * When a team or business unit lookup fails, that source contributes nothing
 * (membership-derived business units still count) and the failure is logged
 * on the context.
 */
export const resolveWorkflowPrincipal = async (
  context: Reactory.Server.IReactoryContext,
  options: IResolveWorkflowPrincipalOptions = {},
): Promise<IWorkflowPrincipal> => {
  const user = (context?.user ?? null) as any;
  const partner = (context?.partner ?? null) as any;
  const principal = buildWorkflowPrincipal(user, partner);
  if (!principal.userId) return principal;

  const userId = principal.userId;
  const findTeamIds = options.findTeamIds ?? findTeamIdsForUser;
  const findBusinessUnits = options.findBusinessUnits ?? findBusinessUnitsForUser;

  // Promise.resolve().then(...) also turns a synchronous throw into a rejection.
  const [teamIds, businessUnits] = await Promise.all([
    Promise.resolve().then(() => findTeamIds(userId)).catch((error: unknown) => {
      warnOnContext(context, `[WorkflowAccess] Team lookup failed for user ${userId}; team grants are ignored for this request`, error);
      return [] as string[];
    }),
    Promise.resolve().then(() => findBusinessUnits(userId)).catch((error: unknown) => {
      warnOnContext(context, `[WorkflowAccess] Business unit lookup failed for user ${userId}; only memberships place the user in business units for this request`, error);
      return [] as IWorkflowPrincipalBusinessUnit[];
    }),
  ]);

  return buildWorkflowPrincipal(user, partner, { teamIds, businessUnits });
};
