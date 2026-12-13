/**
 * The checks on a user-owned workflow's sharing settings before they are
 * stored (WP-32, decisions D5 and D6).
 *
 * The owner, or a workflow administrator of the definition's client, sets
 * the visibility: `private` (the owner and workflow administrators only) or
 * `shared`. A shared definition names at least one of: roles, organisations,
 * business units, teams and people. Sharing grants view, run and the right to
 * create one's own schedules (decision D6), never edit; how the names combine
 * is the access service's rule (decision D5).
 *
 * Everything named must exist and belong to the definition's client:
 *
 * - a role is one of the client's application roles;
 * - an organisation is not deleted and is open to the client (public, or its
 *   `clients.active` lists the client and `clients.denied` does not);
 * - a business unit or a team is not deleted and belongs to such an
 *   organisation;
 * - a person is a user who is not deleted and has an enabled membership in
 *   the client.
 *
 * An owner who is not a workflow administrator may name only organisations,
 * business units and teams they belong to themselves, read from their
 * principal: an enabled membership of the client, a business unit that lists
 * them, a team whose members include them. A workflow administrator of the
 * client may name any in the client.
 *
 * Such an owner may name a role only together with an organisation or business
 * unit, so the role narrows that group and never opens the workflow to
 * everyone in the client who holds it. Workflow administrators are not limited.
 *
 * Every problem is reported at once. The messages say "not found in this
 * client" whether an id names nothing or something in another client.
 */
import { BadRequestError } from '@reactory/server-core/exceptions';
import type { IWorkflowPrincipal } from '@reactory/server-modules/reactory-core/workflow/access/types';
import type { WorkflowDefinitionAccessInput } from '@reactory/server-modules/reactory-core/workflow/definitions/WorkflowDefinitionStore';

export type WorkflowSharingVisibility = 'private' | 'shared';

/** The sharing settings as a caller gives them. */
export interface IWorkflowSharingInput {
  visibility: WorkflowSharingVisibility | string;
  roles?: string[] | null;
  organizations?: string[] | null;
  businessUnits?: string[] | null;
  teams?: string[] | null;
  users?: string[] | null;
}

export interface ISharingOrganization {
  id: string;
  deleted?: boolean;
  public?: boolean;
  activeClients?: string[];
  deniedClients?: string[];
}

export interface ISharingBusinessUnit {
  id: string;
  organizationId: string | null;
  deleted?: boolean;
}

export interface ISharingTeam {
  id: string;
  organizationId: string | null;
  deleted?: boolean;
}

export interface ISharingUser {
  id: string;
  deleted?: boolean;
  memberships?: Array<{ clientId?: unknown; enabled?: boolean }>;
}

/** The reads the checks need. Each returns what it found; a missing id is simply absent. */
export interface IWorkflowSharingLookups {
  findOrganizations(ids: string[]): Promise<ISharingOrganization[]>;
  findBusinessUnits(ids: string[]): Promise<ISharingBusinessUnit[]>;
  findTeams(ids: string[]): Promise<ISharingTeam[]>;
  findUsers(ids: string[]): Promise<ISharingUser[]>;
}

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

const idText = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const candidate = typeof value === 'object' && (value as { _id?: unknown })._id !== undefined
    ? (value as { _id?: unknown })._id
    : value;
  const text = candidate === null || candidate === undefined ? '' : String(candidate).trim();
  return text.length > 0 ? text.toLowerCase() : null;
};

const objectIds = (values: unknown[]): any[] => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Types } = require('mongoose');
  return values.map((value) => new Types.ObjectId(String(value)));
};

/** The default reads, over the Mongoose models, required on first use (a literal path, so the build's alias rewrite applies). */
const databaseLookups: IWorkflowSharingLookups = {
  async findOrganizations(ids) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Organization = require('@reactory/server-modules/reactory-core/models/Organization').default;
    const docs: any[] = await Organization.find({ _id: { $in: objectIds(ids) } })
      .select('_id deleted public clients').lean().then();
    return (docs || []).map((doc) => ({
      id: idText(doc._id) as string,
      deleted: doc.deleted === true,
      public: doc.public === true,
      activeClients: Array.isArray(doc.clients?.active) ? doc.clients.active.map(String) : [],
      deniedClients: Array.isArray(doc.clients?.denied) ? doc.clients.denied.map(String) : [],
    }));
  },
  async findBusinessUnits(ids) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const BusinessUnit = require('@reactory/server-modules/reactory-core/models/BusinessUnit').default;
    const docs: any[] = await BusinessUnit.find({ _id: { $in: objectIds(ids) } })
      .select('_id deleted organization').lean().then();
    return (docs || []).map((doc) => ({ id: idText(doc._id) as string, organizationId: idText(doc.organization), deleted: doc.deleted === true }));
  },
  async findTeams(ids) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Team = require('@reactory/server-modules/reactory-core/models/Team').default;
    const docs: any[] = await Team.find({ _id: { $in: objectIds(ids) } })
      .select('_id deleted organization').lean().then();
    return (docs || []).map((doc) => ({ id: idText(doc._id) as string, organizationId: idText(doc.organization), deleted: doc.deleted === true }));
  },
  async findUsers(ids) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const User = require('@reactory/server-modules/reactory-core/models/User').default;
    const docs: any[] = await (User as any).find({ _id: { $in: objectIds(ids) } })
      .select('_id deleted memberships.clientId memberships.enabled').lean().then();
    return (docs || []).map((doc) => ({ id: idText(doc._id) as string, deleted: doc.deleted === true, memberships: doc.memberships || [] }));
  },
};

let lookups: IWorkflowSharingLookups = databaseLookups;

/** Replace some or all of the reads (tests). `null` restores the database reads. */
export function setWorkflowSharingLookups(replacement: Partial<IWorkflowSharingLookups> | null): void {
  lookups = replacement ? { ...databaseLookups, ...replacement } : databaseLookups;
}

const list = (value: unknown, label: string): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestError(`${label} must be a list`);
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw new BadRequestError(`${label} may only hold non-empty strings`);
    const trimmed = item.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
};

/** The client a check is for: the definition's own. */
export interface ISharingClient {
  id: string;
  key: string;
  /** The client's application roles. */
  roles: string[];
}

export interface ICheckWorkflowSharingOptions {
  client: ISharingClient;
  /** Who is setting it. */
  principal: IWorkflowPrincipal;
  /** Whether the caller administers workflows in the client (or holds a platform role). */
  isWorkflowAdmin: boolean;
}

/** The organisations the principal belongs to in its current client. */
const principalOrganizations = (principal: IWorkflowPrincipal): Set<string> => {
  const ids = new Set<string>();
  principal.memberships.forEach((membership) => {
    if (membership.organizationId) ids.add(membership.organizationId.toLowerCase());
  });
  principal.businessUnits.forEach((unit) => {
    if (unit.organizationId) ids.add(unit.organizationId.toLowerCase());
  });
  return ids;
};

const organizationOpenTo = (organization: ISharingOrganization | undefined, clientKey: string): boolean => {
  if (!organization || organization.deleted) return false;
  if ((organization.deniedClients || []).includes(clientKey)) return false;
  return organization.public === true || (organization.activeClients || []).includes(clientKey);
};

/**
 * Check sharing settings and return them as the store takes them. Throws
 * `BadRequestError` listing every problem.
 */
export async function checkWorkflowSharing(
  input: IWorkflowSharingInput,
  options: ICheckWorkflowSharingOptions,
): Promise<WorkflowDefinitionAccessInput> {
  if (!input || typeof input !== 'object') throw new BadRequestError('Sharing settings are required');
  const visibility = String(input.visibility ?? '').trim().toLowerCase();
  if (visibility !== 'private' && visibility !== 'shared') {
    throw new BadRequestError('visibility must be PRIVATE or SHARED');
  }

  const roles = list(input.roles, 'roles');
  const organizations = list(input.organizations, 'organizations').map((id) => id.toLowerCase());
  const businessUnits = list(input.businessUnits, 'businessUnits').map((id) => id.toLowerCase());
  const teams = list(input.teams, 'teams').map((id) => id.toLowerCase());
  const users = list(input.users, 'users').map((id) => id.toLowerCase());

  if (visibility === 'shared' && roles.length + organizations.length + businessUnits.length + teams.length + users.length === 0) {
    throw new BadRequestError('A shared workflow names at least one role, organisation, business unit, team or person');
  }

  const { client, principal, isWorkflowAdmin } = options;
  const problems: string[] = [];
  const notFound = (kind: string, id: string) => problems.push(`${kind} ${id} was not found in this client`);
  const wellFormed = (kind: string, ids: string[]): string[] => ids.filter((id) => {
    if (OBJECT_ID.test(id)) return true;
    notFound(kind, id);
    return false;
  });

  // Roles: the client's application roles.
  const clientRoles = new Set(client.roles || []);
  roles.forEach((role) => {
    if (!clientRoles.has(role)) problems.push(`role ${role} is not a role of this client`);
  });
  // A role narrows a group; it never opens a workflow to everyone in the client
  // who holds it. So an owner who does not administer workflows names a role
  // only together with an organisation or business unit (which must be theirs).
  if (!isWorkflowAdmin && roles.length > 0 && organizations.length + businessUnits.length === 0) {
    problems.push(
      'a role can be named only together with an organisation or business unit you belong to, ' +
      'so that it narrows that group rather than sharing with everyone in the client who holds the role',
    );
  }

  const organizationIds = wellFormed('organisation', organizations);
  const businessUnitIds = wellFormed('business unit', businessUnits);
  const teamIds = wellFormed('team', teams);
  const userIds = wellFormed('person', users);

  const [foundUnits, foundTeams, foundUsers] = await Promise.all([
    businessUnitIds.length ? lookups.findBusinessUnits(businessUnitIds) : Promise.resolve([] as ISharingBusinessUnit[]),
    teamIds.length ? lookups.findTeams(teamIds) : Promise.resolve([] as ISharingTeam[]),
    userIds.length ? lookups.findUsers(userIds) : Promise.resolve([] as ISharingUser[]),
  ]);
  const unitsById = new Map(foundUnits.map((unit) => [String(unit.id).toLowerCase(), unit]));
  const teamsById = new Map(foundTeams.map((team) => [String(team.id).toLowerCase(), team]));
  const usersById = new Map(foundUsers.map((user) => [String(user.id).toLowerCase(), user]));

  // Every organisation named directly or behind a business unit or team.
  const organizationsToRead = new Set<string>(organizationIds);
  [...foundUnits, ...foundTeams].forEach((item) => {
    const organizationId = idText(item.organizationId);
    if (organizationId && OBJECT_ID.test(organizationId)) organizationsToRead.add(organizationId);
  });
  const foundOrganizations = organizationsToRead.size ? await lookups.findOrganizations([...organizationsToRead]) : [];
  const organizationsById = new Map(foundOrganizations.map((organization) => [String(organization.id).toLowerCase(), organization]));
  const inClient = (organizationId: string | null): boolean =>
    !!organizationId && organizationOpenTo(organizationsById.get(organizationId.toLowerCase()), client.key);

  const myOrganizations = principalOrganizations(principal);
  const myUnits = new Set(principal.businessUnits.map((unit) => unit.businessUnitId.toLowerCase()));
  const myTeams = new Set(principal.teamIds.map((id) => id.toLowerCase()));
  const notMine = (kind: string, id: string) =>
    problems.push(`${kind} ${id}: you can share only with ${kind}s you belong to`);

  organizationIds.forEach((id) => {
    if (!inClient(id)) notFound('organisation', id);
    else if (!isWorkflowAdmin && !myOrganizations.has(id)) notMine('organisation', id);
  });
  businessUnitIds.forEach((id) => {
    const unit = unitsById.get(id);
    if (!unit || unit.deleted || !inClient(idText(unit.organizationId))) notFound('business unit', id);
    else if (!isWorkflowAdmin && !myUnits.has(id)) notMine('business unit', id);
  });
  teamIds.forEach((id) => {
    const team = teamsById.get(id);
    if (!team || team.deleted || !inClient(idText(team.organizationId))) notFound('team', id);
    else if (!isWorkflowAdmin && !myTeams.has(id)) notMine('team', id);
  });
  userIds.forEach((id) => {
    const user = usersById.get(id);
    const member = !!user && !user.deleted && (user.memberships || []).some((membership) =>
      membership && membership.enabled !== false && idText(membership.clientId) === client.id.toLowerCase());
    if (!member) notFound('person', id);
  });

  if (problems.length > 0) throw new BadRequestError(`Sharing not saved: ${problems.join('; ')}`, { problems });

  return {
    visibility: visibility as WorkflowSharingVisibility,
    roles,
    organizations: organizationIds,
    businessUnits: businessUnitIds,
    teams: teamIds,
    users: userIds,
  };
}
