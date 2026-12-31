/**
 * Table-driven tests for the workflow access policy (plan section 3.2) and
 * the `core.WorkflowAccessService@1.0.0` service around it.
 *
 * Fixture ids are 24-hex strings so they also pass `ObjectId.isValid`.
 */
jest.mock('@reactory/server-modules/reactory-core/models/Team', () => ({
  __esModule: true,
  default: { find: jest.fn() },
}));
jest.mock('@reactory/server-modules/reactory-core/models/BusinessUnit', () => ({
  __esModule: true,
  default: { find: jest.fn() },
}));

import Team from '@reactory/server-modules/reactory-core/models/Team';
import BusinessUnit from '@reactory/server-modules/reactory-core/models/BusinessUnit';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import {
  WorkflowAccessService,
  WORKFLOW_ACCESS_SERVICE_ID,
} from '../WorkflowAccessService';
import {
  allLocksAtOneScope,
  businessUnitsNeedingOrganization,
  evaluateAccess as evaluatePolicy,
  hasAnyLock,
  resolvePlatformDefault,
  WORKFLOW_PLATFORM_DEFAULT_ENV,
} from '../policy';
import {
  buildWorkflowPrincipal,
  enabledMembershipsInClient,
  findBusinessUnitOrganizations,
  findBusinessUnitsForUser,
  findTeamIdsForUser,
  holdsRole,
  mergeBusinessUnits,
  resolveWorkflowPrincipal,
} from '../principal';
import type {
  IWorkflowAccess,
  IWorkflowAccessDecision,
  IWorkflowPrincipal,
  IWorkflowPrincipalBusinessUnit,
  WorkflowAccessResource,
  WorkflowAccessRule,
  WorkflowLockRule,
  WorkflowPermission,
  WorkflowPlatformDefault,
} from '../types';

// ── fixtures ────────────────────────────────────────────────────────────────

const CLIENT_A = { _id: 'a00000000000000000000001', key: 'tenant-a' };
const CLIENT_B = { _id: 'b00000000000000000000002', key: 'tenant-b' };
const CLIENT_C = { _id: 'c00000000000000000000003', key: 'tenant-c' };

/**
 * The per-client switch for user-owned workflows (WP-62) is on in every
 * client of these fixtures, so the rows below exercise the access rules. The
 * switch has its own rows in `userWorkflowsSwitch.test.ts`.
 */
const SWITCH_ON: Record<string, boolean> = Object.fromEntries(
  [CLIENT_A, CLIENT_B, CLIENT_C].flatMap((client) => [[client.key, true], [client._id, true]]),
);
const evaluateAccess: typeof evaluatePolicy = (principal, permission, resource, options = {}) =>
  evaluatePolicy(principal, permission, resource, { userWorkflowClients: SWITCH_ON, ...options });

const ORG_1 = '0e0000000000000000000001';
const ORG_2 = '0e0000000000000000000002';
const BU_1 = 'b0000000000000000000000a'; // in ORG_1
const BU_2 = 'b0000000000000000000000b'; // in ORG_1
const BU_3 = 'b0000000000000000000000c'; // in ORG_2
const TEAM_1 = '7e0000000000000000000001';
const TEAM_2 = '7e0000000000000000000002';

const OWNER = '5e0000000000000000000001';
const ALICE = '5e0000000000000000000002';
const BOB = '5e0000000000000000000003';
const CAROL = '5e0000000000000000000004';
const DAVE = '5e0000000000000000000005';

type Partner = { _id: string; key: string };

interface IMembershipFixture {
  clientId: string;
  organizationId?: string | null;
  businessUnitId?: string | null;
  roles: string[];
  enabled?: boolean;
}

/** A membership in `client`; org and BU default to none (client level). */
const member = (
  client: Partner,
  roles: string[],
  organizationId: string | null = null,
  businessUnitId: string | null = null,
  enabled?: boolean,
): IMembershipFixture => ({
  clientId: client._id,
  organizationId,
  businessUnitId,
  roles,
  ...(enabled === undefined ? {} : { enabled }),
});

interface IPrincipalFixture {
  id?: string | null;
  memberships?: IMembershipFixture[];
  documentRoles?: string[];
  teams?: string[];
  /** Business units whose `members` list the user (no membership needed). */
  listedIn?: IWorkflowPrincipalBusinessUnit[];
  client?: Partner | null;
}

/** A business unit that lists the user in `BusinessUnit.members`. */
const listed = (businessUnitId: string, organizationId: string | null): IWorkflowPrincipalBusinessUnit =>
  ({ businessUnitId, organizationId });

/** Builds a principal through `buildWorkflowPrincipal`, so the principal rules are exercised too. */
const principalFor = ({
  id = ALICE,
  memberships = [],
  documentRoles = [],
  teams = [],
  listedIn = [],
  client = CLIENT_A,
}: IPrincipalFixture = {}): IWorkflowPrincipal => buildWorkflowPrincipal(
  id ? { _id: id, memberships, roles: documentRoles } : null,
  client,
  { teamIds: teams, businessUnits: listedIn },
);

const USER_IN_A = (id: string = ALICE) => principalFor({ id, memberships: [member(CLIENT_A, ['USER'])] });

const workflow = (access?: IWorkflowAccess | null, origin?: 'module' | 'catalog' | 'user'): WorkflowAccessResource => ({
  kind: 'workflow',
  id: 'sample.Flow@1.0.0',
  ...(origin ? { origin } : {}),
  ...(access === undefined ? {} : { access }),
});

/** A user-owned workflow, bound to client A unless `clients` is given. */
const owned = (access: Partial<IWorkflowAccess> = {}): WorkflowAccessResource => workflow({
  ownerId: OWNER,
  clients: [CLIENT_A.key],
  visibility: 'shared',
  ...access,
}, 'user');

interface IDecisionRow {
  name: string;
  principal: IWorkflowPrincipal;
  permission: WorkflowPermission;
  resource: WorkflowAccessResource;
  allowed: boolean;
  rule: WorkflowAccessRule;
  step?: number;
  platformDefault?: WorkflowPlatformDefault;
  /** Organisations of named units the principal is not in, as the service resolves them. */
  businessUnitOrganizations?: Record<string, string | null>;
}

const decide = (row: IDecisionRow): IWorkflowAccessDecision =>
  evaluateAccess(row.principal, row.permission, row.resource, {
    platformDefault: row.platformDefault,
    businessUnitOrganizations: row.businessUnitOrganizations,
  });

const expectDecision = (row: IDecisionRow) => {
  const decision = decide(row);
  expect({ allowed: decision.allowed, rule: decision.rule }).toEqual({ allowed: row.allowed, rule: row.rule });
  if (row.step !== undefined) expect(decision.step).toBe(row.step);
  expect(typeof decision.reason).toBe('string');
};

// ── workflows: the evaluation order ─────────────────────────────────────────

describe('workflow evaluation order (section 3.2)', () => {
  const rows: IDecisionRow[] = [
    // Row 1: platform roles.
    {
      name: '1. SYSADMIN is allowed even on a private workflow of another client',
      principal: principalFor({ id: DAVE, documentRoles: ['SYSADMIN'] }),
      permission: 'manage',
      resource: owned({ visibility: 'private', clients: [CLIENT_B.key] }),
      allowed: true, rule: 'platform-role', step: 1,
    },
    {
      name: '1. SYSTEM is allowed',
      principal: principalFor({ id: DAVE, documentRoles: ['SYSTEM'], memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'edit',
      resource: owned({ visibility: 'private' }),
      allowed: true, rule: 'platform-role', step: 1,
    },
    {
      name: '1. a document-level ADMIN is not a platform role',
      principal: principalFor({ id: DAVE, documentRoles: ['ADMIN'] }),
      permission: 'view',
      resource: owned({ visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },

    // Row 2: client boundary.
    {
      name: '2. the owner is denied outside the workflow\'s clients',
      principal: principalFor({ id: OWNER, memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ clients: [CLIENT_B.key] }),
      allowed: false, rule: 'client-boundary', step: 2,
    },
    {
      name: '2. a workflow admin of the current client is denied outside the workflow\'s clients',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'])] }),
      permission: 'view',
      resource: workflow({ clients: [CLIENT_B.key] }, 'module'),
      allowed: false, rule: 'client-boundary', step: 2,
    },
    {
      name: '2. a caller with no current client is denied when clients are set',
      principal: principalFor({ id: OWNER, client: null }),
      permission: 'view',
      resource: owned(),
      allowed: false, rule: 'client-boundary', step: 2,
    },
    {
      name: '2. clients may name the client by id as well as by key',
      principal: principalFor({ id: OWNER, memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ clients: [CLIENT_A._id] }),
      allowed: true, rule: 'owner', step: 3,
    },
    {
      name: '2. an empty clients list is not a boundary',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow({ clients: [] }, 'module'),
      allowed: true, rule: 'platform-default', step: 8,
    },

    // Row 3: owner.
    {
      name: '3. the owner may manage their private workflow',
      principal: principalFor({ id: OWNER, memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'manage',
      resource: owned({ visibility: 'private' }),
      allowed: true, rule: 'owner', step: 3,
    },
    {
      name: '3. the owner needs no membership to use their own workflow',
      principal: principalFor({ id: OWNER }),
      permission: 'execute',
      resource: owned({ visibility: 'private' }),
      allowed: true, rule: 'owner', step: 3,
    },

    // Row 4: workflow administrators of this client.
    {
      name: '4. WORKFLOW_ADMIN of this client may edit someone\'s private workflow',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'])] }),
      permission: 'edit',
      resource: owned({ visibility: 'private' }),
      allowed: true, rule: 'workflow-admin', step: 4,
    },
    {
      name: '4. ADMIN of this client may manage someone\'s private workflow',
      principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'])] }),
      permission: 'manage',
      resource: owned({ visibility: 'private' }),
      allowed: true, rule: 'workflow-admin', step: 4,
    },
    {
      name: '4. an organisation-level WORKFLOW_ADMIN is not a client workflow admin',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'], ORG_1)] }),
      permission: 'view',
      resource: owned({ visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },
    {
      name: '4. WORKFLOW_OPERATOR is not a workflow admin',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'])] }),
      permission: 'view',
      resource: owned({ visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },

    // Row 5: private.
    {
      name: '5. a private workflow is denied to a colleague named in users',
      principal: USER_IN_A(),
      permission: 'view',
      resource: owned({ visibility: 'private', users: [ALICE] }),
      allowed: false, rule: 'private', step: 5,
    },
    {
      name: '5. an owned block with no visibility is private',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow({ ownerId: OWNER, clients: [CLIENT_A.key], users: [ALICE] }, 'user'),
      allowed: false, rule: 'private', step: 5,
    },
    {
      name: '5. a private platform workflow is limited to administrators',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow({ visibility: 'private' }, 'module'),
      allowed: false, rule: 'private', step: 5,
    },

    // Row 6: owner-only permissions.
    {
      name: '6. sharing does not grant edit',
      principal: USER_IN_A(),
      permission: 'edit',
      resource: owned({ users: [ALICE] }),
      allowed: false, rule: 'owner-only-permission', step: 6,
    },
    {
      name: '6. sharing does not grant manage',
      principal: USER_IN_A(),
      permission: 'manage',
      resource: owned({ businessUnits: [BU_1] }),
      allowed: false, rule: 'owner-only-permission', step: 6,
    },
    {
      name: '6. the platform default does not grant edit',
      principal: USER_IN_A(),
      permission: 'edit',
      resource: workflow(undefined, 'module'),
      allowed: false, rule: 'owner-only-permission', step: 6,
    },

    // Row 7: people and locks, for each shareable permission.
    ...(['view', 'execute', 'schedule'] as WorkflowPermission[]).flatMap((permission): IDecisionRow[] => [
      {
        name: `7. ${permission}: a user named in users is allowed`,
        principal: USER_IN_A(),
        permission,
        resource: owned({ users: [BOB, ALICE] }),
        allowed: true, rule: 'shared-people', step: 7,
      },
      {
        name: `7. ${permission}: a member of a team in teams is allowed`,
        principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])], teams: [TEAM_1] }),
        permission,
        resource: owned({ teams: [TEAM_1] }),
        allowed: true, rule: 'shared-people', step: 7,
      },
      {
        name: `7. ${permission}: a membership that satisfies the locks is allowed`,
        principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
        permission,
        resource: owned({ businessUnits: [BU_1] }),
        allowed: true, rule: 'shared-locks', step: 7,
      },
    ]),
    {
      name: '7. people grant access even when the caller fails the locks',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_2)] }),
      permission: 'view',
      resource: owned({ organizations: [ORG_1], roles: ['ADMIN'], users: [ALICE] }),
      allowed: true, rule: 'shared-people', step: 7,
    },
    {
      name: '7. failing the locks with no people match is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_2)] }),
      permission: 'view',
      resource: owned({ organizations: [ORG_1] }),
      allowed: false, rule: 'no-grant',
    },
    {
      name: '7. a platform workflow with an unmet lock does not fall back to the platform default',
      principal: USER_IN_A(),
      permission: 'execute',
      resource: workflow({ roles: ['DEPLOYER'] }, 'module'),
      allowed: false, rule: 'no-grant',
    },
    {
      name: '7. a platform workflow with a met role lock is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER', 'DEPLOYER'])] }),
      permission: 'execute',
      resource: workflow({ roles: ['DEPLOYER'] }, 'module'),
      allowed: true, rule: 'shared-locks', step: 7,
    },

    // Row 8: platform default.
    {
      name: '8. legacy-open: a platform workflow with no block may be viewed',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow(undefined, 'module'),
      platformDefault: 'legacy-open',
      allowed: true, rule: 'platform-default', step: 8,
    },
    {
      name: '8. legacy-open: a catalog workflow with an empty shared block may be started',
      principal: USER_IN_A(),
      permission: 'execute',
      resource: workflow({ visibility: 'shared' }, 'catalog'),
      platformDefault: 'legacy-open',
      allowed: true, rule: 'platform-default', step: 8,
    },
    {
      name: '8. legacy-open: a workflow with no origin and no owner is platform-owned',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow(null),
      platformDefault: 'legacy-open',
      allowed: true, rule: 'platform-default', step: 8,
    },
    {
      name: '8. legacy-open does not grant schedule (today only workflow admins create schedules)',
      principal: USER_IN_A(),
      permission: 'schedule',
      resource: workflow(undefined, 'module'),
      platformDefault: 'legacy-open',
      allowed: false, rule: 'platform-default', step: 8,
    },
    {
      name: '8. legacy-open is closed to anonymous callers',
      principal: principalFor({ id: null }),
      permission: 'view',
      resource: workflow(undefined, 'module'),
      platformDefault: 'legacy-open',
      allowed: false, rule: 'platform-default', step: 8,
    },
    ...(['view', 'execute', 'schedule'] as WorkflowPermission[]).map((permission): IDecisionRow => ({
      name: `8. restricted: ${permission} on a platform workflow with no block is denied`,
      principal: USER_IN_A(),
      permission,
      resource: workflow(undefined, 'module'),
      platformDefault: 'restricted',
      allowed: false, rule: 'platform-default', step: 8,
    })),
    {
      name: '8. restricted: workflow admins still see platform workflows (row 4 first)',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'])] }),
      permission: 'execute',
      resource: workflow(undefined, 'module'),
      platformDefault: 'restricted',
      allowed: true, rule: 'workflow-admin', step: 4,
    },
    {
      name: '8. the platform default is legacy-open when no option is given',
      principal: USER_IN_A(),
      permission: 'execute',
      resource: workflow(undefined, 'module'),
      allowed: true, rule: 'platform-default', step: 8,
    },

    // Nothing granted.
    {
      name: 'no grant: a shared user workflow with no locks and no people',
      principal: USER_IN_A(),
      permission: 'view',
      resource: owned(),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'no grant: a platform workflow naming other people does not fall back to the default',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow({ users: [BOB] }, 'module'),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'no grant: a user-origin workflow without an owner is never platform-owned',
      principal: USER_IN_A(),
      permission: 'view',
      resource: workflow(undefined, 'user'),
      // Without a client, no client can have user-owned workflows on (WP-62).
      allowed: false, rule: 'feature-disabled',
    },
  ];

  it.each(rows.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });
});

// ── workflows: the examples in section 3.2 ──────────────────────────────────

describe('section 3.2 examples', () => {
  const examples: IDecisionRow[] = [
    // Mine only.
    {
      name: 'mine only: the owner may edit',
      principal: principalFor({ id: OWNER, memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'edit',
      resource: owned({ visibility: 'private' }),
      allowed: true, rule: 'owner', step: 3,
    },
    {
      name: 'mine only: a colleague in the same business unit is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view',
      resource: owned({ visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },

    // Share with my business unit.
    {
      name: 'my business unit: a member of the unit may execute',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'execute',
      resource: owned({ businessUnits: [BU_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'my business unit: a member of a sibling unit is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_2)] }),
      permission: 'view',
      resource: owned({ businessUnits: [BU_1] }),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'my business unit: an organisation-level member of the parent organisation is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1)] }),
      permission: 'view',
      resource: owned({ businessUnits: [BU_1] }),
      allowed: false, rule: 'no-grant',
    },

    // Share with two colleagues.
    {
      name: 'two colleagues: the first may view',
      principal: USER_IN_A(ALICE),
      permission: 'view',
      resource: owned({ users: [ALICE, BOB] }),
      allowed: true, rule: 'shared-people', step: 7,
    },
    {
      name: 'two colleagues: the second may schedule',
      principal: USER_IN_A(BOB),
      permission: 'schedule',
      resource: owned({ users: [ALICE, BOB] }),
      allowed: true, rule: 'shared-people', step: 7,
    },
    {
      name: 'two colleagues: a third is denied',
      principal: USER_IN_A(CAROL),
      permission: 'view',
      resource: owned({ users: [ALICE, BOB] }),
      allowed: false, rule: 'no-grant',
    },

    // My business unit, plus one person outside it.
    {
      name: 'unit plus one: a unit member is allowed by the lock',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view',
      resource: owned({ businessUnits: [BU_1], users: [CAROL] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'unit plus one: the named person outside the unit is allowed',
      principal: principalFor({ id: CAROL, memberships: [member(CLIENT_A, ['USER'], ORG_2)] }),
      permission: 'execute',
      resource: owned({ businessUnits: [BU_1], users: [CAROL] }),
      allowed: true, rule: 'shared-people', step: 7,
    },
    {
      name: 'unit plus one: anyone else is denied',
      principal: principalFor({ id: DAVE, memberships: [member(CLIENT_A, ['USER'], ORG_2)] }),
      permission: 'view',
      resource: owned({ businessUnits: [BU_1], users: [CAROL] }),
      allowed: false, rule: 'no-grant',
    },

    // Platform workflow for admins of one organisation in two clients.
    ...(() => {
      const adminsOfOrg1 = workflow({ clients: [CLIENT_A.key, CLIENT_B.key], organizations: [ORG_1], roles: ['ADMIN'] }, 'module');
      return [
        {
          name: 'org admins: an ORG_1 admin in the first client is allowed',
          principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], ORG_1)] }),
          permission: 'execute' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: true, rule: 'shared-locks' as WorkflowAccessRule, step: 7,
        },
        {
          name: 'org admins: an ORG_1 admin in the second client is allowed',
          principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['ADMIN'], ORG_1)] }),
          permission: 'execute' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: true, rule: 'shared-locks' as WorkflowAccessRule, step: 7,
        },
        {
          name: 'org admins: an ORG_1 admin in a third client is denied at the boundary',
          principal: principalFor({ client: CLIENT_C, memberships: [member(CLIENT_C, ['ADMIN'], ORG_1)] }),
          permission: 'view' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: false, rule: 'client-boundary' as WorkflowAccessRule, step: 2,
        },
        {
          name: 'org admins: an admin of another organisation is denied',
          principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], ORG_2)] }),
          permission: 'view' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: false, rule: 'no-grant' as WorkflowAccessRule,
        },
        {
          name: 'org admins: a plain member of ORG_1 is denied',
          principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1)] }),
          permission: 'view' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: false, rule: 'no-grant' as WorkflowAccessRule,
        },
        {
          name: 'org admins: ADMIN and ORG_1 on different memberships do not combine',
          principal: principalFor({
            memberships: [member(CLIENT_A, ['ADMIN'], ORG_2), member(CLIENT_A, ['USER'], ORG_1)],
          }),
          permission: 'view' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: false, rule: 'no-grant' as WorkflowAccessRule,
        },
        {
          // Reversed by the role-scope correction: the role must be held at ORG_1 or wider.
          name: 'org admins: a business-unit ADMIN inside ORG_1 is denied (the role is held below the organisation)',
          principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], ORG_1, BU_1)] }),
          permission: 'view' as WorkflowPermission,
          resource: adminsOfOrg1,
          allowed: false, rule: 'no-grant' as WorkflowAccessRule,
        },
      ];
    })(),
  ];

  it.each(examples.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });
});

// ── memberships, clients, teams ─────────────────────────────────────────────

describe('memberships, client boundary and teams', () => {
  const unitWorkflow = owned({ businessUnits: [BU_1] });
  const operatorsOfOrg1 = owned({ organizations: [ORG_1], roles: ['WORKFLOW_OPERATOR'] });

  const rows: IDecisionRow[] = [
    // Disabled memberships.
    {
      name: 'a disabled business-unit membership confers nothing',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1, false)] }),
      permission: 'view',
      resource: unitWorkflow,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'a membership with no enabled flag counts as enabled',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view',
      resource: unitWorkflow,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'a disabled client-level ADMIN is not a workflow admin',
      principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], null, null, false)] }),
      permission: 'view',
      resource: owned({ visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },
    {
      name: 'a disabled client-level role does not cover the locked organisation',
      principal: principalFor({
        memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'], null, null, false), member(CLIENT_A, ['USER'], ORG_1)],
      }),
      permission: 'view',
      resource: operatorsOfOrg1,
      allowed: false, rule: 'no-grant',
    },

    // Wider scope covers narrower.
    {
      name: 'a client-level role covers the locked organisation',
      principal: principalFor({
        memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR']), member(CLIENT_A, ['USER'], ORG_1)],
      }),
      permission: 'view',
      resource: operatorsOfOrg1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'an organisation-level role covers a locked business unit of that organisation',
      principal: principalFor({
        memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'], ORG_1), member(CLIENT_A, ['USER'], ORG_1, BU_1)],
      }),
      permission: 'view',
      resource: owned({ businessUnits: [BU_1], roles: ['WORKFLOW_OPERATOR'] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'a role held in one business unit does not cover a sibling unit',
      principal: principalFor({
        memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'], ORG_1, BU_1), member(CLIENT_A, ['USER'], ORG_1, BU_2)],
      }),
      permission: 'view',
      resource: owned({ businessUnits: [BU_2], roles: ['WORKFLOW_OPERATOR'] }),
      allowed: false, rule: 'no-grant',
    },
    {
      // Reversed by the role-scope correction: a wider scope covers the organisation, membership or not.
      name: 'a client-level role holder with no membership in the locked organisation is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'])] }),
      permission: 'view',
      resource: operatorsOfOrg1,
      allowed: true, rule: 'shared-locks', step: 7,
    },

    // Across clients.
    {
      name: 'a matching membership in another client is ignored',
      principal: principalFor({ memberships: [member(CLIENT_B, ['USER'], ORG_1, BU_1)] }),
      permission: 'view',
      // A platform workflow, so neither a client list nor the switch for
      // user-owned workflows (WP-62) decides before the membership rule.
      resource: workflow({ visibility: 'shared', businessUnits: [BU_1] }, 'module'),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'an ADMIN of another client is not a workflow admin here',
      principal: principalFor({ memberships: [member(CLIENT_B, ['ADMIN']), member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },
    {
      name: 'a named user is denied when operating in another client',
      principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['USER'])] }),
      permission: 'view',
      resource: owned({ users: [ALICE] }),
      allowed: false, rule: 'client-boundary', step: 2,
    },
    {
      name: 'a workflow bound to the current client by key is allowed for a named user',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ users: [ALICE] }),
      allowed: true, rule: 'shared-people', step: 7,
    },

    // Teams.
    {
      name: 'a member of a listed team is allowed',
      principal: principalFor({ teams: [TEAM_2, TEAM_1], memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'execute',
      resource: owned({ teams: [TEAM_1] }),
      allowed: true, rule: 'shared-people', step: 7,
    },
    {
      name: 'a member of an unlisted team is denied',
      principal: principalFor({ teams: [TEAM_2], memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ teams: [TEAM_1] }),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'team membership does not cross the client boundary',
      principal: principalFor({ teams: [TEAM_1], memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ teams: [TEAM_1], clients: [CLIENT_B.key] }),
      allowed: false, rule: 'client-boundary', step: 2,
    },
    {
      name: 'team membership does not open a private workflow',
      principal: principalFor({ teams: [TEAM_1], memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view',
      resource: owned({ teams: [TEAM_1], visibility: 'private' }),
      allowed: false, rule: 'private', step: 5,
    },
  ];

  it.each(rows.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });
});

// ── role lock scope (correction 1) ──────────────────────────────────────────
//
// A listed role must be held at the scope the other locks name, or wider:
// User.hasRole(clientId, role, organizationId, businessUnitId) on enabled
// memberships. DEPLOYER is used so that row 4 (ADMIN, WORKFLOW_ADMIN) never
// decides first.

describe('role lock scope', () => {
  const rolesOnly = owned({ roles: ['DEPLOYER'] });
  const rolesInOrg1 = owned({ organizations: [ORG_1], roles: ['DEPLOYER'] });
  const rolesInBu1 = owned({ businessUnits: [BU_1], roles: ['DEPLOYER'] });
  const BU_1_IN_ORG_1 = { [BU_1]: ORG_1 };

  const rows: IDecisionRow[] = [
    // Roles only: client level.
    {
      name: 'roles only: a client-level holder is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'])] }),
      permission: 'execute', resource: rolesOnly,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles only: an organisation-level holder is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1)] }),
      permission: 'execute', resource: rolesOnly,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles only: a business-unit-level holder is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1, BU_1)] }),
      permission: 'execute', resource: rolesOnly,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles only: ADMIN of one business unit does not pass roles: [ADMIN]',
      principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], ORG_1, BU_1)] }),
      permission: 'execute', resource: workflow({ roles: ['ADMIN'] }, 'module'),
      allowed: false, rule: 'no-grant',
    },

    // Roles with organisations: a listed organisation or the client.
    {
      name: 'roles + organisations: a holder at the listed organisation is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1)] }),
      permission: 'execute', resource: rolesInOrg1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles + organisations: a client-level holder with no membership in the organisation is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'])] }),
      permission: 'execute', resource: rolesInOrg1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles + organisations: a business-unit-level holder inside the organisation is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1, BU_1)] }),
      permission: 'execute', resource: rolesInOrg1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles + organisations: a holder at another organisation is denied, even as a member of the listed one',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_2), member(CLIENT_A, ['USER'], ORG_1)] }),
      permission: 'execute', resource: rolesInOrg1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles + organisations: any listed organisation will do',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_2)] }),
      permission: 'execute', resource: owned({ organizations: [ORG_1, ORG_2], roles: ['DEPLOYER'] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },

    // Roles with business units: the unit, its organisation, or the client.
    {
      name: 'roles + business units: a holder at the listed unit is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1, BU_1)] }),
      permission: 'execute', resource: rolesInBu1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles + business units: a holder at the unit\'s organisation who is in the unit is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1), member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'execute', resource: rolesInBu1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles + business units: a holder at the unit\'s organisation who is not in the unit is allowed (organisation resolved by the service)',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1)] }),
      permission: 'execute', resource: rolesInBu1,
      businessUnitOrganizations: BU_1_IN_ORG_1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles + business units: an organisation-level holder is denied when the unit\'s organisation is unknown',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1)] }),
      permission: 'execute', resource: rolesInBu1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles + business units: a holder at another organisation is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_2)] }),
      permission: 'execute', resource: rolesInBu1,
      businessUnitOrganizations: BU_1_IN_ORG_1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles + business units: a client-level holder is allowed without being in the unit',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'])] }),
      permission: 'execute', resource: rolesInBu1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'roles + business units: a holder at a sibling unit is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1, BU_2)] }),
      permission: 'execute', resource: rolesInBu1,
      businessUnitOrganizations: BU_1_IN_ORG_1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles + business units: being listed in the unit\'s members grants no role',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'execute', resource: rolesInBu1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'roles + business units: the unit\'s organisation comes from BusinessUnit.members when the user is listed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1)], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'execute', resource: rolesInBu1,
      allowed: true, rule: 'shared-locks', step: 7,
    },

    // Organisation or business unit locks without roles: membership, as before.
    {
      name: 'no roles, organisations: an organisation-level member is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1)] }),
      permission: 'view', resource: owned({ organizations: [ORG_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'no roles, organisations: a business-unit member inside the organisation is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view', resource: owned({ organizations: [ORG_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'no roles, organisations: a client-level member is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'view', resource: owned({ organizations: [ORG_1] }),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'no roles, organisations: a user listed in a unit of the organisation is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'view', resource: owned({ organizations: [ORG_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'no roles, business units: a member of the unit is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view', resource: owned({ businessUnits: [BU_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'no roles, business units: an organisation-level member of the unit\'s organisation is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1)] }),
      permission: 'view', resource: owned({ businessUnits: [BU_1] }),
      businessUnitOrganizations: BU_1_IN_ORG_1,
      allowed: false, rule: 'no-grant',
    },

    // Organisations and business units both set: the unit must belong to a listed organisation.
    {
      name: 'organisations + business units: a member of a unit in a listed organisation is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view', resource: owned({ organizations: [ORG_1], businessUnits: [BU_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'organisations + business units: a member of a unit outside the listed organisations is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view', resource: owned({ organizations: [ORG_2], businessUnits: [BU_1] }),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'organisations + business units: only the units inside a listed organisation count',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_2, BU_3)] }),
      permission: 'view', resource: owned({ organizations: [ORG_1], businessUnits: [BU_1, BU_3] }),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'organisations + business units: a user listed in the unit is allowed when the unit is in a listed organisation',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'view', resource: owned({ organizations: [ORG_1], businessUnits: [BU_1] }),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'organisations + business units + roles: a client-level holder is allowed when the unit is in a listed organisation',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'])] }),
      permission: 'execute', resource: owned({ organizations: [ORG_1], businessUnits: [BU_1], roles: ['DEPLOYER'] }),
      businessUnitOrganizations: BU_1_IN_ORG_1,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'organisations + business units + roles: a client-level holder is denied when no unit is in a listed organisation',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'])] }),
      permission: 'execute', resource: owned({ organizations: [ORG_2], businessUnits: [BU_1], roles: ['DEPLOYER'] }),
      businessUnitOrganizations: BU_1_IN_ORG_1,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'organisations + business units + roles: denied when the unit\'s organisation is unknown',
      principal: principalFor({ memberships: [member(CLIENT_A, ['DEPLOYER'])] }),
      permission: 'execute', resource: owned({ organizations: [ORG_1], businessUnits: [BU_1], roles: ['DEPLOYER'] }),
      allowed: false, rule: 'no-grant',
    },
  ];

  it.each(rows.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });

  it('names the units whose organisation must be resolved', () => {
    const principal = principalFor({ memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] });
    expect(businessUnitsNeedingOrganization(principal, { businessUnits: [BU_1, BU_2], roles: ['DEPLOYER'] })).toEqual([BU_2]);
    expect(businessUnitsNeedingOrganization(principal, { businessUnits: [BU_2], organizations: [ORG_1] })).toEqual([BU_2]);
    expect(businessUnitsNeedingOrganization(principal, { businessUnits: [BU_2] })).toEqual([]);
    expect(businessUnitsNeedingOrganization(principal, { roles: ['DEPLOYER'] })).toEqual([]);
    expect(businessUnitsNeedingOrganization(principal, null)).toEqual([]);
  });
});

// ── business unit membership from BusinessUnit.members (correction 2) ───────

describe('business unit membership from BusinessUnit.members', () => {
  const myUnit = owned({ businessUnits: [BU_1] });

  const rows: IDecisionRow[] = [
    {
      name: 'share with my business unit: a user only in BusinessUnit.members is allowed',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'execute', resource: myUnit,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'share with my business unit: a user listed with no membership at all is allowed in the workflow\'s client',
      principal: principalFor({ listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'view', resource: myUnit,
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'share with my business unit: a user listed in another unit is denied',
      principal: principalFor({ memberships: [member(CLIENT_A, ['USER'])], listedIn: [listed(BU_2, ORG_1)] }),
      permission: 'view', resource: myUnit,
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'a listed user still cannot edit',
      principal: principalFor({ listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'edit', resource: myUnit,
      allowed: false, rule: 'owner-only-permission', step: 6,
    },
    {
      name: 'the clients boundary applies to a listed user',
      principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['USER'])], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'view', resource: myUnit,
      allowed: false, rule: 'client-boundary', step: 2,
    },
    {
      // Pins today's behaviour: BusinessUnit.members has no client, so with no
      // `clients` on the workflow the entry counts in every client, where a
      // membership counts only in its own (see the next row).
      name: 'with no clients on the workflow, a BusinessUnit.members entry counts in any client',
      principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['USER'])], listedIn: [listed(BU_1, ORG_1)] }),
      permission: 'view', resource: workflow({ businessUnits: [BU_1] }, 'module'),
      allowed: true, rule: 'shared-locks', step: 7,
    },
    {
      name: 'with no clients on the workflow, a membership naming the unit counts only in its own client',
      principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['USER']), member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      permission: 'view', resource: workflow({ businessUnits: [BU_1] }, 'module'),
      allowed: false, rule: 'no-grant',
    },
  ];

  it.each(rows.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });

  it('merges both sources into one entry per unit, preferring the unit document\'s organisation', () => {
    const memberships = enabledMembershipsInClient({
      memberships: [member(CLIENT_A, ['USER'], ORG_2, BU_1), member(CLIENT_A, ['USER'], ORG_1, BU_2)],
    }, CLIENT_A._id);
    expect(mergeBusinessUnits(memberships, [listed(BU_1, ORG_1), listed(BU_3, null)])).toEqual([
      { businessUnitId: BU_1, organizationId: ORG_1 },
      { businessUnitId: BU_3, organizationId: null },
      { businessUnitId: BU_2, organizationId: ORG_1 },
    ]);
    expect(mergeBusinessUnits(
      enabledMembershipsInClient({ memberships: [member(CLIENT_A, ['USER'], ORG_2, BU_3)] }, CLIENT_A._id),
      [listed(BU_3, null)],
    )).toEqual([{ businessUnitId: BU_3, organizationId: ORG_2 }]);
  });

  it('ignores a disabled membership but keeps the listing for the same unit', () => {
    const principal = principalFor({
      memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1, false)],
      listedIn: [listed(BU_1, ORG_1)],
    });
    expect(principal.memberships).toEqual([]);
    expect(principal.businessUnits).toEqual([{ businessUnitId: BU_1, organizationId: ORG_1 }]);
  });
});

// ── schedules and instances ─────────────────────────────────────────────────

describe('schedule rules (owner, or workflow admin of the same client)', () => {
  const schedule = (ownerId: string | null, clientId: string | null): WorkflowAccessResource => ({
    kind: 'schedule', id: 'nightly', ownerId, clientId,
  });

  const rows: IDecisionRow[] = [
    {
      name: 'the owner may manage their schedule',
      principal: principalFor({ id: OWNER, memberships: [member(CLIENT_A, ['USER'])] }),
      permission: 'manage', resource: schedule(OWNER, CLIENT_A._id),
      allowed: true, rule: 'owner',
    },
    {
      name: 'the owner is denied while operating in another client',
      principal: principalFor({ id: OWNER, client: CLIENT_B, memberships: [member(CLIENT_B, ['USER'])] }),
      permission: 'view', resource: schedule(OWNER, CLIENT_A._id),
      allowed: false, rule: 'client-boundary',
    },
    {
      name: 'WORKFLOW_ADMIN of the same client may manage it',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'])] }),
      permission: 'manage', resource: schedule(OWNER, CLIENT_A._id),
      allowed: true, rule: 'workflow-admin',
    },
    {
      name: 'ADMIN of the same client may view it',
      principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'])] }),
      permission: 'view', resource: schedule(OWNER, CLIENT_A.key),
      allowed: true, rule: 'workflow-admin',
    },
    {
      name: 'a workflow admin of another client is denied',
      principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['WORKFLOW_ADMIN'])] }),
      permission: 'view', resource: schedule(OWNER, CLIENT_A._id),
      allowed: false, rule: 'client-boundary',
    },
    {
      name: 'WORKFLOW_OPERATOR is not enough for a schedule',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'])] }),
      permission: 'view', resource: schedule(OWNER, CLIENT_A._id),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'another user is denied, even one who may run the workflow',
      principal: USER_IN_A(),
      permission: 'view', resource: schedule(OWNER, CLIENT_A._id),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'SYSADMIN is allowed across clients',
      principal: principalFor({ id: DAVE, documentRoles: ['SYSADMIN'], client: CLIENT_C }),
      permission: 'manage', resource: schedule(OWNER, CLIENT_A._id),
      allowed: true, rule: 'platform-role',
    },
    {
      name: 'a platform schedule (no owner, no client) is open to workflow admins',
      principal: principalFor({ memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'])] }),
      permission: 'view', resource: schedule(null, null),
      allowed: true, rule: 'workflow-admin',
    },
    {
      name: 'a platform schedule is denied to a user',
      principal: USER_IN_A(),
      permission: 'view', resource: schedule(null, null),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'a disabled ADMIN membership does not reach a schedule',
      principal: principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], null, null, false)] }),
      permission: 'view', resource: schedule(OWNER, CLIENT_A._id),
      allowed: false, rule: 'no-grant',
    },
  ];

  it.each(rows.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });
});

describe('instance rules (initiator, or workflow admin or operator of the same client)', () => {
  const instance = (initiatorId: string | null, clientId: string | null): WorkflowAccessResource => ({
    kind: 'instance', id: 'run-1', initiatorId, clientId,
  });

  const rows: IDecisionRow[] = [
    {
      name: 'the initiator may view their run (client by tenant key)',
      principal: USER_IN_A(),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: true, rule: 'initiator',
    },
    {
      name: 'the initiator may cancel their run (client by id)',
      principal: USER_IN_A(),
      permission: 'manage', resource: instance(ALICE, CLIENT_A._id),
      allowed: true, rule: 'initiator',
    },
    {
      name: 'the initiator is denied while operating in another client',
      principal: principalFor({ client: CLIENT_B, memberships: [member(CLIENT_B, ['USER'])] }),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: false, rule: 'client-boundary',
    },
    {
      name: 'WORKFLOW_OPERATOR of the same client may act on any run',
      principal: principalFor({ id: BOB, memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'])] }),
      permission: 'manage', resource: instance(ALICE, CLIENT_A.key),
      allowed: true, rule: 'workflow-operator',
    },
    {
      name: 'WORKFLOW_ADMIN of the same client may view any run',
      principal: principalFor({ id: BOB, memberships: [member(CLIENT_A, ['WORKFLOW_ADMIN'])] }),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: true, rule: 'workflow-admin',
    },
    {
      name: 'ADMIN of the same client may view any run',
      principal: principalFor({ id: BOB, memberships: [member(CLIENT_A, ['ADMIN'])] }),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: true, rule: 'workflow-admin',
    },
    {
      name: 'an operator of another client is denied',
      principal: principalFor({ id: BOB, client: CLIENT_B, memberships: [member(CLIENT_B, ['WORKFLOW_OPERATOR'])] }),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: false, rule: 'client-boundary',
    },
    {
      name: 'an organisation-level operator is not a client operator',
      principal: principalFor({ id: BOB, memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'], ORG_1)] }),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'the owner of the workflow does not see other people\'s runs',
      principal: USER_IN_A(OWNER),
      permission: 'view', resource: instance(ALICE, CLIENT_A.key),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'SYSTEM is allowed',
      principal: principalFor({ id: DAVE, documentRoles: ['SYSTEM'] }),
      permission: 'manage', resource: instance(ALICE, CLIENT_B.key),
      allowed: true, rule: 'platform-role',
    },
    {
      name: 'a run with no client is open to operators of the current client',
      principal: principalFor({ id: BOB, memberships: [member(CLIENT_A, ['WORKFLOW_OPERATOR'])] }),
      permission: 'view', resource: instance(null, null),
      allowed: true, rule: 'workflow-operator',
    },
    {
      name: 'a run with no initiator is denied to a user',
      principal: USER_IN_A(),
      permission: 'view', resource: instance(null, CLIENT_A.key),
      allowed: false, rule: 'no-grant',
    },
    {
      name: 'an anonymous caller is denied',
      principal: principalFor({ id: null }),
      permission: 'view', resource: instance(null, null),
      allowed: false, rule: 'no-grant',
    },
  ];

  it.each(rows.map((row) => [row.name, row]))('%s', (_name, row) => {
    expectDecision(row as IDecisionRow);
  });

  it('denies an unknown resource kind', () => {
    const decision = evaluateAccess(USER_IN_A(), 'view', { kind: 'other' } as unknown as WorkflowAccessResource);
    expect(decision).toMatchObject({ allowed: false, rule: 'no-grant' });
  });
});

// ── decision D5: the lock rule is one swappable function ────────────────────

describe('lock combination (decision D5)', () => {
  it('requires at least one lock', () => {
    expect(hasAnyLock({ visibility: 'shared', users: [ALICE] })).toBe(false);
    expect(allLocksAtOneScope(USER_IN_A(), { visibility: 'shared' })).toBe(false);
  });

  it('can be replaced through the policy options', () => {
    // An "any lock matches" alternative: ORG_2 satisfies the role lock alone.
    const anyLockMatches: WorkflowLockRule = (principal, access) => principal.memberships.some((membership) =>
      (access.organizations || []).includes(membership.organizationId as string)
      || (access.roles || []).some((role) => membership.roles.includes(role)));
    const principal = principalFor({ memberships: [member(CLIENT_A, ['ADMIN'], ORG_2)] });
    const resource = workflow({ organizations: [ORG_1], roles: ['ADMIN'] }, 'module');

    expect(evaluateAccess(principal, 'view', resource).allowed).toBe(false);
    expect(evaluateAccess(principal, 'view', resource, { lockRule: anyLockMatches })).toMatchObject({
      allowed: true, rule: 'shared-locks',
    });
  });

  it('is not consulted for owner-only permissions or private workflows', () => {
    const lockRule = jest.fn(() => true);
    const principal = USER_IN_A();
    expect(evaluateAccess(principal, 'edit', owned({ roles: ['USER'] }), { lockRule }).allowed).toBe(false);
    expect(evaluateAccess(principal, 'view', owned({ roles: ['USER'], visibility: 'private' }), { lockRule }).allowed).toBe(false);
    expect(lockRule).not.toHaveBeenCalled();
  });
});

// ── decision D8: configuration ──────────────────────────────────────────────

describe('platform default configuration (decision D8)', () => {
  it.each([
    ['no option and no variable', undefined, {}, 'legacy-open', 'default', false],
    ['the variable set to restricted', undefined, { [WORKFLOW_PLATFORM_DEFAULT_ENV]: 'restricted' }, 'restricted', 'environment', false],
    ['the variable set to legacy-open', undefined, { [WORKFLOW_PLATFORM_DEFAULT_ENV]: 'legacy-open' }, 'legacy-open', 'environment', false],
    ['the variable in another case', undefined, { [WORKFLOW_PLATFORM_DEFAULT_ENV]: ' Restricted ' }, 'restricted', 'environment', false],
    ['an empty variable', undefined, { [WORKFLOW_PLATFORM_DEFAULT_ENV]: '  ' }, 'legacy-open', 'default', false],
    ['an unrecognised variable fails closed', undefined, { [WORKFLOW_PLATFORM_DEFAULT_ENV]: 'open' }, 'restricted', 'environment', true],
    ['an option over the variable', 'legacy-open', { [WORKFLOW_PLATFORM_DEFAULT_ENV]: 'restricted' }, 'legacy-open', 'option', false],
    ['an option alone', 'restricted', {}, 'restricted', 'option', false],
    ['an unrecognised option fails closed', 'closed', {}, 'restricted', 'option', true],
  ])('%s', (_name, option, env, value, source, warns) => {
    const resolved = resolvePlatformDefault(option, env as Record<string, string>);
    expect(resolved.value).toBe(value);
    expect(resolved.source).toBe(source);
    expect(!!resolved.warning).toBe(warns);
  });
});

// ── principal resolution ────────────────────────────────────────────────────

describe('principal', () => {
  const objectId = (hex: string) => ({ toString: () => hex, toHexString: () => hex });

  it('keeps only the enabled memberships of the current client, with ids as strings', () => {
    const user = {
      _id: objectId(ALICE),
      roles: ['USER', 'ADMIN', 'SYSADMIN'],
      memberships: [
        { clientId: objectId(CLIENT_A._id), organizationId: objectId(ORG_1), businessUnitId: objectId(BU_1), roles: ['USER'] },
        { clientId: CLIENT_A._id, organizationId: null as string | null, businessUnitId: null as string | null, roles: ['WORKFLOW_ADMIN'], enabled: true },
        { clientId: CLIENT_A._id, organizationId: ORG_2, roles: ['ADMIN'], enabled: false },
        { clientId: CLIENT_B._id, roles: ['ADMIN'] },
        null,
      ],
    };

    const principal = buildWorkflowPrincipal(
      user,
      { _id: objectId(CLIENT_A._id), key: CLIENT_A.key },
      { teamIds: [TEAM_1, TEAM_1], businessUnits: [listed(BU_3, ORG_2)] },
    );

    expect(principal).toEqual({
      userId: ALICE,
      clientId: CLIENT_A._id,
      clientKey: CLIENT_A.key,
      memberships: [
        { clientId: CLIENT_A._id, organizationId: ORG_1, businessUnitId: BU_1, roles: ['USER'] },
        { clientId: CLIENT_A._id, organizationId: null, businessUnitId: null, roles: ['WORKFLOW_ADMIN'] },
      ],
      businessUnits: [
        { businessUnitId: BU_3, organizationId: ORG_2 },
        { businessUnitId: BU_1, organizationId: ORG_1 },
      ],
      teamIds: [TEAM_1],
      platformRoles: ['SYSADMIN'],
    });
  });

  it('never reads client roles from the user document, even with no memberships', () => {
    const principal = buildWorkflowPrincipal({ _id: ALICE, roles: ['ADMIN', 'WORKFLOW_ADMIN'] }, CLIENT_A);
    expect(principal.memberships).toEqual([]);
    expect(principal.platformRoles).toEqual([]);
    expect(evaluateAccess(principal, 'view', owned({ visibility: 'private' }))).toMatchObject({ allowed: false, rule: 'private' });
  });

  it('is anonymous without a user', () => {
    expect(buildWorkflowPrincipal(null, CLIENT_A, { teamIds: [TEAM_1], businessUnits: [listed(BU_1, ORG_1)] })).toEqual({
      userId: null, clientId: CLIENT_A._id, clientKey: CLIENT_A.key, memberships: [], businessUnits: [], teamIds: [], platformRoles: [],
    });
  });

  it('has no memberships without a current client', () => {
    expect(enabledMembershipsInClient({ memberships: [member(CLIENT_A, ['ADMIN'])] }, null)).toEqual([]);
  });

  it('applies the wider-scope rule of User.hasRole', () => {
    const memberships = [
      { clientId: CLIENT_A._id, organizationId: null, businessUnitId: null, roles: ['A'] },
      { clientId: CLIENT_A._id, organizationId: ORG_1, businessUnitId: null, roles: ['B'] },
      { clientId: CLIENT_A._id, organizationId: ORG_1, businessUnitId: BU_1, roles: ['C'] },
    ];
    expect(holdsRole(memberships, 'A', ORG_1, BU_1)).toBe(true);
    expect(holdsRole(memberships, 'B', ORG_1, BU_1)).toBe(true);
    expect(holdsRole(memberships, 'C', ORG_1, BU_1)).toBe(true);
    expect(holdsRole(memberships, 'C', ORG_1, null)).toBe(false);
    expect(holdsRole(memberships, 'B', ORG_2, null)).toBe(false);
    expect(holdsRole(memberships, 'B', null, null)).toBe(false);
    // The business unit is matched by its id, so an unknown organisation still finds a unit-level role.
    expect(holdsRole(memberships, 'C', null, BU_1)).toBe(true);
    expect(holdsRole(memberships, 'B', null, BU_1)).toBe(false);
  });

  describe('resolveWorkflowPrincipal', () => {
    const find = (Team as unknown as { find: jest.Mock }).find;
    const findUnits = (BusinessUnit as unknown as { find: jest.Mock }).find;
    /** A mocked `Model.find(...).select(...).lean()` chain resolving to `rows`. */
    const chain = (rows: unknown[]) => {
      const lean = jest.fn().mockResolvedValue(rows);
      const select = jest.fn(() => ({ lean }));
      return { select, lean };
    };

    beforeEach(() => {
      find.mockReset();
      findUnits.mockReset();
      find.mockReturnValue(chain([]));
      findUnits.mockReturnValue(chain([]));
    });

    it('reads team ids from Team.members, excluding deleted teams', async () => {
      const { select } = chain([{ _id: objectId(TEAM_1) }, { _id: TEAM_2 }]);
      find.mockReturnValue({ select });

      const principal = await resolveWorkflowPrincipal({
        user: { _id: ALICE, memberships: [member(CLIENT_A, ['USER'])] },
        partner: CLIENT_A,
      } as unknown as Reactory.Server.IReactoryContext);

      expect(find).toHaveBeenCalledTimes(1);
      const [query] = find.mock.calls[0];
      expect(String(query.members)).toBe(ALICE);
      expect(query.deleted).toEqual({ $ne: true });
      expect(select).toHaveBeenCalledWith('_id');
      expect(principal.teamIds).toEqual([TEAM_1, TEAM_2]);
    });

    it('reads business units from BusinessUnit.members, excluding deleted units, with their organisation', async () => {
      const { select } = chain([{ _id: objectId(BU_1), organization: objectId(ORG_1) }, { _id: BU_3 }]);
      findUnits.mockReturnValue({ select });

      const principal = await resolveWorkflowPrincipal({
        user: { _id: ALICE, memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_2)] },
        partner: CLIENT_A,
      } as unknown as Reactory.Server.IReactoryContext);

      expect(findUnits).toHaveBeenCalledTimes(1);
      const [query] = findUnits.mock.calls[0];
      expect(String(query.members)).toBe(ALICE);
      expect(query.deleted).toEqual({ $ne: true });
      expect(select).toHaveBeenCalledWith('_id organization');
      expect(principal.businessUnits).toEqual([
        { businessUnitId: BU_1, organizationId: ORG_1 },
        { businessUnitId: BU_3, organizationId: null },
        { businessUnitId: BU_2, organizationId: ORG_1 },
      ]);
      expect(evaluateAccess(principal, 'view', owned({ businessUnits: [BU_1] }))).toMatchObject({ allowed: true, rule: 'shared-locks' });
    });

    it('does not query teams or business units for an invalid user id', async () => {
      await expect(findTeamIdsForUser('not-an-object-id')).resolves.toEqual([]);
      await expect(findBusinessUnitsForUser('not-an-object-id')).resolves.toEqual([]);
      expect(find).not.toHaveBeenCalled();
      expect(findUnits).not.toHaveBeenCalled();
    });

    it('does not look up teams or business units for an anonymous caller', async () => {
      const findTeamIds = jest.fn();
      const findBusinessUnits = jest.fn();
      const principal = await resolveWorkflowPrincipal(
        { user: null, partner: CLIENT_A } as unknown as Reactory.Server.IReactoryContext,
        { findTeamIds, findBusinessUnits },
      );
      expect(principal.userId).toBeNull();
      expect(findTeamIds).not.toHaveBeenCalled();
      expect(findBusinessUnits).not.toHaveBeenCalled();
    });

    it('fails closed on BusinessUnit.members when that lookup throws, keeping membership units', async () => {
      const warn = jest.fn();
      const principal = await resolveWorkflowPrincipal(
        { user: { _id: ALICE, memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_2)] }, partner: CLIENT_A, warn } as unknown as Reactory.Server.IReactoryContext,
        { findTeamIds: async () => [TEAM_1], findBusinessUnits: () => { throw new Error('database unavailable'); } },
      );
      expect(principal.businessUnits).toEqual([{ businessUnitId: BU_2, organizationId: ORG_1 }]);
      expect(principal.teamIds).toEqual([TEAM_1]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(evaluateAccess(principal, 'view', owned({ businessUnits: [BU_1] }))).toMatchObject({ allowed: false, rule: 'no-grant' });
    });

    it('looks up the organisation of named units, mapping deleted, missing and invalid ids to null', async () => {
      const { select } = chain([{ _id: objectId(BU_1), organization: objectId(ORG_1) }]);
      findUnits.mockReturnValue({ select });

      await expect(findBusinessUnitOrganizations([BU_1, BU_2, 'not-an-object-id'])).resolves.toEqual({
        [BU_1]: ORG_1, [BU_2]: null, 'not-an-object-id': null,
      });
      const [query] = findUnits.mock.calls[0];
      expect(query._id.$in.map(String)).toEqual([BU_1, BU_2]);
      expect(query.deleted).toEqual({ $ne: true });
      expect(select).toHaveBeenCalledWith('_id organization');
    });

    it('does not query unit organisations when no id is valid', async () => {
      await expect(findBusinessUnitOrganizations(['x'])).resolves.toEqual({ x: null });
      expect(findUnits).not.toHaveBeenCalled();
    });

    it('fails closed on teams when the lookup throws, and logs a warning', async () => {
      const warn = jest.fn();
      const principal = await resolveWorkflowPrincipal(
        { user: { _id: ALICE, memberships: [member(CLIENT_A, ['USER'])] }, partner: CLIENT_A, warn } as unknown as Reactory.Server.IReactoryContext,
        { findTeamIds: () => Promise.reject(new Error('database unavailable')) },
      );
      expect(principal.teamIds).toEqual([]);
      expect(principal.memberships).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});

// ── the service ─────────────────────────────────────────────────────────────

describe('WorkflowAccessService', () => {
  const contextFor = (user: unknown, partner: Partner | null = CLIENT_A) => ({
    user,
    partner,
    log: jest.fn(),
    warn: jest.fn(),
  }) as unknown as Reactory.Server.IReactoryContext;

  const alice = { _id: ALICE, memberships: [member(CLIENT_A, ['USER'], ORG_1, BU_1)] };
  const create = (props: Record<string, unknown> = {}, context = contextFor(alice)) =>
    new WorkflowAccessService({
      isUserWorkflowsEnabled: async () => true,
      findTeamIds: jest.fn().mockResolvedValue([TEAM_1]),
      findBusinessUnits: jest.fn().mockResolvedValue([]),
      findBusinessUnitOrganizations: jest.fn().mockResolvedValue({}),
      ...props,
    }, context);

  const envBefore = process.env[WORKFLOW_PLATFORM_DEFAULT_ENV];
  afterEach(() => {
    if (envBefore === undefined) delete process.env[WORKFLOW_PLATFORM_DEFAULT_ENV];
    else process.env[WORKFLOW_PLATFORM_DEFAULT_ENV] = envBefore;
  });

  it('is declared as core.WorkflowAccessService@1.0.0', () => {
    interface IDeclaredService {
      id: string;
      service: (props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) => unknown;
    }
    const definition = (WorkflowAccessService as unknown as { reactory: IDeclaredService }).reactory;
    expect(WORKFLOW_ACCESS_SERVICE_ID).toBe('core.WorkflowAccessService@1.0.0');
    expect(definition).toMatchObject({
      id: 'core.WorkflowAccessService@1.0.0',
      nameSpace: 'core',
      name: 'WorkflowAccessService',
      version: '1.0.0',
    });
    const instance = definition.service({} as Reactory.Service.IReactoryServiceProps, contextFor(alice)) as WorkflowAccessService;
    expect(instance).toBeInstanceOf(WorkflowAccessService);
  });

  it('can: resolves the principal from the context, including teams', async () => {
    const service = create();
    await expect(service.can('view', owned({ businessUnits: [BU_1] }))).resolves.toBe(true);
    await expect(service.can('view', owned({ teams: [TEAM_1] }))).resolves.toBe(true);
    await expect(service.can('view', owned({ teams: [TEAM_2] }))).resolves.toBe(false);
    await expect(service.can('edit', owned({ businessUnits: [BU_1] }))).resolves.toBe(false);
  });

  it('resolves the principal once per context', async () => {
    const findTeamIds = jest.fn().mockResolvedValue([]);
    const service = create({ findTeamIds });
    await service.can('view', owned());
    await service.can('view', owned());
    await service.filter('view', [owned(), owned()]);
    expect(findTeamIds).toHaveBeenCalledTimes(1);
  });

  it('re-resolves the principal after the execution context changes', async () => {
    const findTeamIds = jest.fn().mockResolvedValue([]);
    const service = create({ findTeamIds });
    expect((await service.getPrincipal()).userId).toBe(ALICE);
    service.setExecutionContext(contextFor({ _id: BOB, memberships: [] }));
    expect((await service.getPrincipal()).userId).toBe(BOB);
    expect(findTeamIds).toHaveBeenCalledTimes(2);
  });

  it('assert: returns the decision when allowed', async () => {
    await expect(create().assert('execute', owned({ users: [ALICE] }))).resolves.toMatchObject({
      allowed: true, rule: 'shared-people', step: 7,
    });
  });

  it('assert: throws InsufficientPermissions with the deciding rule when denied', async () => {
    const promise = create().assert('view', owned({ visibility: 'private' }));
    await expect(promise).rejects.toBeInstanceOf(InsufficientPermissions);
    await expect(promise).rejects.toMatchObject({
      meta: { permission: 'view', resourceKind: 'workflow', resourceId: 'sample.Flow@1.0.0', rule: 'private', step: 5 },
    });
  });

  it('filter: keeps the items the caller may access, through a mapper', async () => {
    const items = [
      { name: 'mine', access: { ownerId: ALICE, clients: [CLIENT_A.key], visibility: 'private' } },
      { name: 'unit', access: { ownerId: OWNER, clients: [CLIENT_A.key], visibility: 'shared', businessUnits: [BU_1] } },
      { name: 'other-unit', access: { ownerId: OWNER, clients: [CLIENT_A.key], visibility: 'shared', businessUnits: [BU_2] } },
      { name: 'platform', access: null },
      { name: 'other-client', access: { clients: [CLIENT_B.key] } },
    ];
    const visible = await create().filter('view', items, (item) => ({
      kind: 'workflow', id: item.name, origin: item.access?.ownerId ? 'user' : 'module', access: item.access as IWorkflowAccess,
    }));
    expect(visible.map((item) => item.name)).toEqual(['mine', 'unit', 'platform']);
  });

  it('filter: accepts resources directly and returns [] for no items', async () => {
    const service = create();
    const resources: WorkflowAccessResource[] = [
      { kind: 'instance', initiatorId: ALICE, clientId: CLIENT_A.key },
      { kind: 'instance', initiatorId: BOB, clientId: CLIENT_A.key },
      { kind: 'schedule', ownerId: ALICE, clientId: CLIENT_A._id },
    ];
    await expect(service.filter('view', resources)).resolves.toEqual([resources[0], resources[2]]);
    await expect(service.filter('view', [])).resolves.toEqual([]);
  });

  it('uses an explicit principal instead of the context', async () => {
    const findTeamIds = jest.fn();
    const service = create({ findTeamIds });
    const sysadmin = principalFor({ id: DAVE, documentRoles: ['SYSADMIN'] });
    await expect(service.can('manage', owned({ visibility: 'private' }), sysadmin)).resolves.toBe(true);
    expect(service.decide('manage', owned({ visibility: 'private' }), sysadmin)).toMatchObject({ rule: 'platform-role' });
    expect(findTeamIds).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy-open (default)', {}, undefined, 'legacy-open', true],
    ['restricted through the environment', {}, 'restricted', 'restricted', false],
    ['restricted through props, over the environment', { platformDefault: 'restricted' }, 'legacy-open', 'restricted', false],
    ['legacy-open through props, over the environment', { platformDefault: 'legacy-open' }, 'restricted', 'legacy-open', true],
  ])('platform default: %s', async (_name, props, env, expected, executeAllowed) => {
    if (env === undefined) delete process.env[WORKFLOW_PLATFORM_DEFAULT_ENV];
    else process.env[WORKFLOW_PLATFORM_DEFAULT_ENV] = env as string;
    const service = create(props as Record<string, unknown>);
    expect(service.platformDefault).toBe(expected);
    await expect(service.can('execute', workflow(undefined, 'module'))).resolves.toBe(executeAllowed);
  });

  it('logs a warning for an unrecognised platform default and restricts', async () => {
    const context = contextFor(alice);
    const service = create({ platformDefault: 'wide-open' }, context);
    expect(service.platformDefault).toBe('restricted');
    expect((context.log as jest.Mock).mock.calls.some(([, , level]) => level === 'warn')).toBe(true);
    await expect(service.can('view', workflow(undefined, 'module'))).resolves.toBe(false);
  });

  it('applies a lock rule passed in props', async () => {
    const service = create({ lockRule: () => true });
    await expect(service.can('view', owned({ organizations: [ORG_2] }))).resolves.toBe(true);
  });

  it('reports the platform default on startup', async () => {
    const context = contextFor(alice);
    await expect(create({}, context).onStartup()).resolves.toBe(true);
    expect(context.log).toHaveBeenCalled();
  });

  describe('business units', () => {
    const deployerOfOrg1 = { _id: BOB, memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1)] };

    it('share with my business unit: allows a user found only in BusinessUnit.members', async () => {
      const service = create(
        { findBusinessUnits: jest.fn().mockResolvedValue([listed(BU_2, ORG_1)]) },
        contextFor({ _id: CAROL, memberships: [member(CLIENT_A, ['USER'])] }),
      );
      await expect(service.can('execute', owned({ businessUnits: [BU_2] }))).resolves.toBe(true);
      await expect(service.can('execute', owned({ businessUnits: [BU_1] }))).resolves.toBe(false);
    });

    it('resolves the organisation of a unit the caller is not in, once, then caches it', async () => {
      const findBusinessUnitOrganizations = jest.fn().mockResolvedValue({ [BU_2]: ORG_1 });
      const service = create({ findBusinessUnitOrganizations }, contextFor(deployerOfOrg1));
      const resource = owned({ businessUnits: [BU_2], roles: ['DEPLOYER'] });

      await expect(service.can('execute', resource)).resolves.toBe(true);
      await expect(service.assert('execute', resource)).resolves.toMatchObject({ rule: 'shared-locks' });
      expect(findBusinessUnitOrganizations).toHaveBeenCalledTimes(1);
      expect(findBusinessUnitOrganizations).toHaveBeenCalledWith([BU_2]);
    });

    it('caches a unit that was not found as unknown, which fails closed', async () => {
      const findBusinessUnitOrganizations = jest.fn().mockResolvedValue({});
      const service = create({ findBusinessUnitOrganizations }, contextFor(deployerOfOrg1));
      const resource = owned({ businessUnits: [BU_2], roles: ['DEPLOYER'] });

      await expect(service.can('execute', resource)).resolves.toBe(false);
      await expect(service.can('execute', resource)).resolves.toBe(false);
      expect(findBusinessUnitOrganizations).toHaveBeenCalledTimes(1);
    });

    it('filter: resolves the units of every item in one lookup', async () => {
      const findBusinessUnitOrganizations = jest.fn().mockResolvedValue({ [BU_2]: ORG_1, [BU_3]: ORG_2 });
      const service = create({ findBusinessUnitOrganizations }, contextFor(deployerOfOrg1));
      const items = [
        owned({ businessUnits: [BU_2], roles: ['DEPLOYER'] }),
        owned({ businessUnits: [BU_3], roles: ['DEPLOYER'] }),
        owned({ businessUnits: [BU_2], organizations: [ORG_1], roles: ['DEPLOYER'] }),
      ];
      const visible = await service.filter('execute', items);
      expect(visible).toEqual([items[0], items[2]]);
      expect(findBusinessUnitOrganizations).toHaveBeenCalledTimes(1);
      expect([...findBusinessUnitOrganizations.mock.calls[0][0]].sort()).toEqual([BU_2, BU_3].sort());
    });

    it('does not look up units the caller already belongs to, or units no role or organisation lock needs', async () => {
      const findBusinessUnitOrganizations = jest.fn().mockResolvedValue({});
      const service = create(
        { findBusinessUnitOrganizations },
        contextFor({ _id: BOB, memberships: [member(CLIENT_A, ['DEPLOYER'], ORG_1), member(CLIENT_A, ['USER'], ORG_1, BU_1)] }),
      );
      await expect(service.can('execute', owned({ businessUnits: [BU_1], roles: ['DEPLOYER'] }))).resolves.toBe(true);
      await expect(service.can('view', owned({ businessUnits: [BU_2] }))).resolves.toBe(false);
      expect(findBusinessUnitOrganizations).not.toHaveBeenCalled();
    });

    it('fails closed and logs a warning when the unit lookup throws, and retries next time', async () => {
      const findBusinessUnitOrganizations = jest.fn()
        .mockRejectedValueOnce(new Error('database unavailable'))
        .mockResolvedValueOnce({ [BU_2]: ORG_1 });
      const context = contextFor(deployerOfOrg1);
      const service = create({ findBusinessUnitOrganizations }, context);
      const resource = owned({ businessUnits: [BU_2], roles: ['DEPLOYER'] });

      await expect(service.can('execute', resource)).resolves.toBe(false);
      expect((context.log as jest.Mock).mock.calls.some(([, , level]) => level === 'warn')).toBe(true);
      await expect(service.can('execute', resource)).resolves.toBe(true);
      expect(findBusinessUnitOrganizations).toHaveBeenCalledTimes(2);
    });

    it('decide uses only organisations already resolved', async () => {
      const service = create({ findBusinessUnitOrganizations: jest.fn().mockResolvedValue({ [BU_2]: ORG_1 }) }, contextFor(deployerOfOrg1));
      const principal = await service.getPrincipal();
      const resource = owned({ businessUnits: [BU_2], roles: ['DEPLOYER'] });
      expect(service.decide('execute', resource, principal).allowed).toBe(false);
      await service.explain('execute', resource);
      expect(service.decide('execute', resource, principal).allowed).toBe(true);
    });
  });
});
