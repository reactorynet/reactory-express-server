/**
 * WP-32: the checks on a user-owned workflow's sharing settings (decisions D5
 * and D6): everything named exists and belongs to the workflow's client, and
 * an owner who is not a workflow administrator names only organisations,
 * business units and teams they belong to.
 */
import { BadRequestError } from '@reactory/server-core/exceptions';
import { buildWorkflowPrincipal } from '../../../workflow/access/principal';
import { checkWorkflowSharing, setWorkflowSharingLookups } from '../userDefinitionSharing';

const CLIENT = { id: 'ca6000000000000000000000', key: 'client-a', roles: ['USER', 'REPORTER', 'WORKFLOW_AUTHOR'] };
const OTHER = 'cb6000000000000000000000';

const ID = {
  myOrg: 'b60000000000000000000001',
  otherOrg: 'b60000000000000000000002',
  foreignOrg: 'b60000000000000000000003',
  deniedOrg: 'b60000000000000000000004',
  deletedOrg: 'b60000000000000000000005',
  publicOrg: 'b60000000000000000000006',
  myUnit: 'b61000000000000000000001',
  listedUnit: 'b61000000000000000000002',
  otherUnit: 'b61000000000000000000003',
  foreignUnit: 'b61000000000000000000004',
  deletedUnit: 'b61000000000000000000005',
  myTeam: 'b62000000000000000000001',
  otherTeam: 'b62000000000000000000002',
  foreignTeam: 'b62000000000000000000003',
  deletedTeam: 'b62000000000000000000004',
  orphanTeam: 'b62000000000000000000005',
  colleague: 'a60000000000000000000002',
  deletedUser: 'a60000000000000000000003',
  foreignUser: 'a60000000000000000000004',
  disabledUser: 'a60000000000000000000005',
  missing: 'b69999999999999999999999',
};

const OWNER = {
  _id: 'a60000000000000000000001',
  memberships: [
    { clientId: CLIENT.id, organizationId: null, businessUnitId: null, roles: ['USER', 'WORKFLOW_AUTHOR'], enabled: true },
    { clientId: CLIENT.id, organizationId: ID.myOrg, businessUnitId: ID.myUnit, roles: ['USER'], enabled: true },
  ],
};

const ownerPrincipal = buildWorkflowPrincipal(OWNER, { _id: CLIENT.id, key: CLIENT.key }, {
  teamIds: [ID.myTeam],
  // A unit whose members list the owner, with no membership for it.
  businessUnits: [{ businessUnitId: ID.listedUnit, organizationId: ID.myOrg }],
});

beforeAll(() => {
  const organizations: Record<string, any> = {
    [ID.myOrg]: { activeClients: [CLIENT.key] },
    [ID.otherOrg]: { activeClients: [CLIENT.key] },
    [ID.foreignOrg]: { activeClients: ['client-b'] },
    [ID.deniedOrg]: { activeClients: [CLIENT.key], deniedClients: [CLIENT.key] },
    [ID.deletedOrg]: { activeClients: [CLIENT.key], deleted: true },
    [ID.publicOrg]: { public: true },
  };
  const units: Record<string, any> = {
    [ID.myUnit]: { organizationId: ID.myOrg },
    [ID.listedUnit]: { organizationId: ID.myOrg },
    [ID.otherUnit]: { organizationId: ID.otherOrg },
    [ID.foreignUnit]: { organizationId: ID.foreignOrg },
    [ID.deletedUnit]: { organizationId: ID.myOrg, deleted: true },
  };
  const teams: Record<string, any> = {
    [ID.myTeam]: { organizationId: ID.myOrg },
    [ID.otherTeam]: { organizationId: ID.myOrg },
    [ID.foreignTeam]: { organizationId: ID.foreignOrg },
    [ID.deletedTeam]: { organizationId: ID.myOrg, deleted: true },
    [ID.orphanTeam]: { organizationId: null },
  };
  const users: Record<string, any> = {
    [ID.colleague]: { memberships: [{ clientId: CLIENT.id, enabled: true }] },
    [ID.deletedUser]: { deleted: true, memberships: [{ clientId: CLIENT.id }] },
    [ID.foreignUser]: { memberships: [{ clientId: OTHER }] },
    [ID.disabledUser]: { memberships: [{ clientId: CLIENT.id, enabled: false }] },
  };
  const pick = (table: Record<string, any>) => async (ids: string[]) =>
    ids.filter((id) => table[id]).map((id) => ({ id, ...table[id] }));
  setWorkflowSharingLookups({
    findOrganizations: pick(organizations),
    findBusinessUnits: pick(units),
    findTeams: pick(teams),
    findUsers: pick(users),
  });
});

afterAll(() => setWorkflowSharingLookups(null));

const asOwner = (access: any) => checkWorkflowSharing(access, { client: CLIENT, principal: ownerPrincipal, isWorkflowAdmin: false });
const asAdmin = (access: any) => checkWorkflowSharing(access, { client: CLIENT, principal: ownerPrincipal, isWorkflowAdmin: true });

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(BadRequestError);
  return (error as Error).message;
};

describe('checkWorkflowSharing', () => {
  it('accepts what an owner may name and returns it as the store takes it', async () => {
    await expect(asOwner({
      visibility: 'SHARED',
      roles: ['REPORTER'],
      organizations: [ID.myOrg.toUpperCase()],
      businessUnits: [ID.myUnit, ID.listedUnit],
      teams: [ID.myTeam, ID.myTeam],
      users: [ID.colleague],
    })).resolves.toEqual({
      visibility: 'shared',
      roles: ['REPORTER'],
      organizations: [ID.myOrg],
      businessUnits: [ID.myUnit, ID.listedUnit],
      teams: [ID.myTeam],
      users: [ID.colleague],
    });
  });

  it('accepts private with nothing named, and refuses shared with nothing named', async () => {
    await expect(asOwner({ visibility: 'PRIVATE' })).resolves.toMatchObject({ visibility: 'private', teams: [] });
    expect(await refusal(asOwner({ visibility: 'SHARED' }))).toMatch(/names at least one/);
    expect(await refusal(asOwner({ visibility: 'PUBLIC', users: [ID.colleague] }))).toMatch(/PRIVATE or SHARED/);
  });

  it('refuses a role that is not one of the client\'s roles', async () => {
    expect(await refusal(asOwner({ visibility: 'SHARED', roles: ['SUPERUSER'] }))).toMatch(/role SUPERUSER is not a role of this client/);
  });

  it.each([
    ['does not exist', ID.missing],
    ['is in another client', ID.foreignOrg],
    ['denies the client', ID.deniedOrg],
    ['is deleted', ID.deletedOrg],
    ['is not an id', 'my-org'],
  ])('refuses an organisation that %s, for owners and administrators alike', async (_label, id) => {
    for (const check of [asOwner, asAdmin]) {
      expect(await refusal(check({ visibility: 'SHARED', organizations: [id] }))).toMatch(/organisation .* was not found in this client/);
    }
  });

  it.each([
    ['does not exist', ID.missing],
    ['belongs to an organisation of another client', ID.foreignUnit],
    ['is deleted', ID.deletedUnit],
  ])('refuses a business unit that %s', async (_label, id) => {
    expect(await refusal(asAdmin({ visibility: 'SHARED', businessUnits: [id] }))).toMatch(/business unit .* was not found in this client/);
  });

  it.each([
    ['does not exist', ID.missing],
    ['belongs to an organisation of another client', ID.foreignTeam],
    ['is deleted', ID.deletedTeam],
    ['has no organisation', ID.orphanTeam],
  ])('refuses a team that %s', async (_label, id) => {
    expect(await refusal(asAdmin({ visibility: 'SHARED', teams: [id] }))).toMatch(/team .* was not found in this client/);
  });

  it.each([
    ['does not exist', ID.missing],
    ['is deleted', ID.deletedUser],
    ['has no membership in the client', ID.foreignUser],
    ['has only a disabled membership in the client', ID.disabledUser],
  ])('refuses a person who %s', async (_label, id) => {
    expect(await refusal(asAdmin({ visibility: 'SHARED', users: [id] }))).toMatch(/person .* was not found in this client/);
  });

  it('lets an owner who is not a workflow administrator name only the groups they belong to', async () => {
    expect(await refusal(asOwner({ visibility: 'SHARED', organizations: [ID.otherOrg] }))).toMatch(/only with organisations you belong to/);
    expect(await refusal(asOwner({ visibility: 'SHARED', businessUnits: [ID.otherUnit] }))).toMatch(/only with business units you belong to/);
    expect(await refusal(asOwner({ visibility: 'SHARED', teams: [ID.otherTeam] }))).toMatch(/only with teams you belong to/);
    // A public organisation is in the client, but the owner is not in it.
    expect(await refusal(asOwner({ visibility: 'SHARED', organizations: [ID.publicOrg] }))).toMatch(/only with organisations you belong to/);
  });

  it('lets a workflow administrator name any organisation, business unit and team of the client', async () => {
    await expect(asAdmin({
      visibility: 'SHARED',
      organizations: [ID.otherOrg, ID.publicOrg],
      businessUnits: [ID.otherUnit],
      teams: [ID.otherTeam],
    })).resolves.toMatchObject({ organizations: [ID.otherOrg, ID.publicOrg], businessUnits: [ID.otherUnit], teams: [ID.otherTeam] });
  });

  describe('a role, for an owner who is not a workflow administrator', () => {
    it('is refused alone, or with only teams and people, so it never opens a workflow to the whole client', async () => {
      for (const access of [
        { visibility: 'SHARED', roles: ['REPORTER'] },
        { visibility: 'SHARED', roles: ['REPORTER'], teams: [ID.myTeam], users: [ID.colleague] },
      ]) {
        expect(await refusal(asOwner(access))).toMatch(/a role can be named only together with an organisation or business unit you belong to/);
      }
    });

    it('is accepted with their own business unit, or their own organisation', async () => {
      await expect(asOwner({ visibility: 'SHARED', roles: ['REPORTER'], businessUnits: [ID.myUnit] }))
        .resolves.toMatchObject({ roles: ['REPORTER'], businessUnits: [ID.myUnit] });
      await expect(asOwner({ visibility: 'SHARED', roles: ['REPORTER'], organizations: [ID.myOrg] }))
        .resolves.toMatchObject({ roles: ['REPORTER'], organizations: [ID.myOrg] });
    });

    it('is not limited for a workflow administrator', async () => {
      await expect(asAdmin({ visibility: 'SHARED', roles: ['REPORTER'] })).resolves.toMatchObject({ roles: ['REPORTER'], organizations: [], businessUnits: [] });
    });
  });

  it('reports every problem at once', async () => {
    const message = await refusal(asOwner({
      visibility: 'SHARED', roles: ['NOPE'], teams: [ID.otherTeam, ID.foreignTeam], users: [ID.foreignUser],
    }));
    expect(message).toMatch(/role NOPE/);
    expect(message).toMatch(new RegExp(`team ${ID.otherTeam}: you can share only`));
    expect(message).toMatch(new RegExp(`team ${ID.foreignTeam} was not found`));
    expect(message).toMatch(new RegExp(`person ${ID.foreignUser} was not found`));
  });
});
