/**
 * A world for testing user-owned workflow definitions through
 * ReactoryWorkflowService (WP-32).
 *
 * Real: the workflow service, `core.WorkflowAccessService`, the definition
 * store over the model the caller gives (in memory, or MongoDB), the runner's
 * loader (`UserWorkflowDefinitions`), the step registry and the restricted
 * builder. Stand-ins: the runner around them (a registry, the loader's
 * registration rules, a recorded `startWorkflow`), the organisation, business
 * unit, team and user reads the sharing checks make, and the audit service.
 *
 * Callers, in client A unless named otherwise:
 * - Alice and Bob: authors (WORKFLOW_AUTHOR). Alice belongs to organisation
 *   O1, its business unit U1 and team T1;
 * - Carol: a user without the author role;
 * - Dave: a user in team T1 (Alice's team);
 * - a workflow administrator of client A;
 * - an administrator of client B, who is also an author there;
 * - Eve: a user of client B only.
 */
import ReactoryWorkflowService from '../../ReactoryWorkflowService';
import { setWorkflowSharingLookups } from '../../userDefinitionSharing';
import { selectWorkflowByName } from '../../workflowAccess';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../../workflow/access/WorkflowAccessService';
import { UserWorkflowDefinitions } from '../../../../workflow/definitions/UserWorkflowDefinitions';
import { FakeDefinitionRunner } from '../../../../workflow/definitions/__tests__/support/runnerScenarios';
import {
  setUserWorkflowsSwitchLookup,
  USER_WORKFLOWS_ON_SETTING,
  userWorkflowsSwitchFromClients,
} from '../../../../workflow/definitions/userWorkflowsSwitch';

export interface ITestClient {
  _id: string;
  key: string;
  applicationRoles: string[];
  settings: Array<{ name: string; data: any }>;
  getSetting(name: string, defaultValue?: any, create?: boolean): { data: any };
}

export const makeClient = (_id: string, key: string): ITestClient => ({
  _id,
  key,
  applicationRoles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_AUTHOR', 'REPORTER'],
  settings: [],
  getSetting(name: string, defaultValue: any = null) {
    return this.settings.find((setting: { name: string }) => setting.name === name) || { data: defaultValue };
  },
});

export interface ITestMembership {
  clientId: string;
  organizationId: string | null;
  businessUnitId: string | null;
  roles: string[];
  enabled: boolean;
}

export interface ITestUser {
  _id: string;
  email: string;
  deleted?: boolean;
  roles?: string[];
  memberships: ITestMembership[];
}

const membership = (client: { _id: string }, roles: string[], organizationId: string | null = null, businessUnitId: string | null = null): ITestMembership => ({
  clientId: client._id, organizationId, businessUnitId, roles, enabled: true,
});

/** Organisation, business unit and team ids. */
export const IDS = {
  O1: 'b10000000000000000000001',
  O2: 'b10000000000000000000002',
  OB: 'b10000000000000000000003',
  U1: 'b20000000000000000000001',
  U2: 'b20000000000000000000002',
  T1: 'b30000000000000000000001',
  T2: 'b30000000000000000000002',
  TB: 'b30000000000000000000003',
  MISSING: 'b90000000000000000000009',
};

export const makeUsers = (clientA: ITestClient, clientB: ITestClient) => ({
  alice: {
    _id: 'a20000000000000000000001',
    email: 'alice@example.test',
    memberships: [
      membership(clientA, ['USER', 'WORKFLOW_AUTHOR']),
      membership(clientA, ['USER'], IDS.O1, IDS.U1),
    ],
  } as ITestUser,
  bob: { _id: 'a20000000000000000000002', email: 'bob@example.test', memberships: [membership(clientA, ['USER', 'WORKFLOW_AUTHOR'])] } as ITestUser,
  carol: { _id: 'a20000000000000000000003', email: 'carol@example.test', memberships: [membership(clientA, ['USER'])] } as ITestUser,
  dave: { _id: 'a20000000000000000000004', email: 'dave@example.test', memberships: [membership(clientA, ['USER'])] } as ITestUser,
  wfAdmin: { _id: 'a20000000000000000000005', email: 'wf-admin@example.test', memberships: [membership(clientA, ['USER', 'WORKFLOW_ADMIN'])] } as ITestUser,
  adminB: {
    _id: 'a20000000000000000000006',
    email: 'admin-b@example.test',
    memberships: [membership(clientB, ['USER', 'WORKFLOW_ADMIN', 'ADMIN', 'WORKFLOW_AUTHOR'])],
  } as ITestUser,
  eve: { _id: 'a20000000000000000000007', email: 'eve@example.test', memberships: [membership(clientB, ['USER'])] } as ITestUser,
});

/** A platform workflow every signed-in user may view and start. */
export const PLATFORM_WORKFLOW = {
  nameSpace: 'core', name: 'Open', version: '1.0.0', category: 'workflow', component: { id: 'core.Open@1.0.0' },
};

/** A minimal workflow of safe steps. The store sets nameSpace, name and version. */
export const safeYaml = (message = 'hello'): string => `nameSpace: anything
name: anything
version: 9.9.9
secrets:
  - name: report.token
    description: Token for the report service
  - name: report.extra
    required: false
steps:
  - id: greet
    type: log
    config:
      message: "${message}"
`;

/** A workflow with a privileged step. */
export const privilegedYaml = `nameSpace: anything
name: anything
version: 1.0.0
steps:
  - id: shell
    type: cli_command
    config:
      command: echo
`;

/** A safe workflow with `count` log steps. */
export const manyStepsYaml = (count: number): string => `steps:
${Array.from({ length: count }, (_unused, index) => `  - id: step${index}
    type: log
    config:
      message: "step ${index}"`).join('\n')}
`;

/** The runner stand-in: the loader's registration rules plus what the service calls. */
export class ServiceTestRunner extends FakeDefinitionRunner {
  readonly context: any = {};
  definitions: UserWorkflowDefinitions | null = null;
  readonly startWorkflow = jest.fn(async () => 'instance-1');

  isInitialized() { return true; }

  async initialize() { /* already */ }

  getWorkflowByName(nameSpace: string, name: string, version?: string) {
    return selectWorkflowByName(this.workflows as any[], nameSpace, name, version);
  }

  getWorkflowWithId(id: string) {
    return this.workflows.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id);
  }

  getLifecycleManager() {
    return { getInstancesByWorkflowId: (): any[] => [], getAllWorkflowInstances: (): any[] => [] };
  }

  getWorkflowInstance(): any { return null; }

  getScheduler(): any { return null; }

  getConfiguration(): any { return undefined; }

  getUserDefinitions() { return this.definitions; }
}

export interface IUserDefinitionWorld {
  clientA: ITestClient;
  clientB: ITestClient;
  users: ReturnType<typeof makeUsers>;
  runner: ServiceTestRunner;
  definitions: UserWorkflowDefinitions;
  /** Team id -> member ids. A test may change it. */
  teams: Record<string, string[]>;
  audit: { logAuditEvent: jest.Mock };
  serviceFor(user: ITestUser | null, client?: ITestClient): ReactoryWorkflowService;
  contextFor(user: ITestUser | null, client?: ITestClient): any;
  auditEvents(action?: string): any[];
  /** Set the client's `workflow.definitions.limits`. */
  setLimits(client: ITestClient, data: Record<string, number>): void;
  stop(): void;
}

/** Build the world over a definition model (in memory or MongoDB). */
export function createUserDefinitionWorld(model: any): IUserDefinitionWorld {
  const clientA = makeClient('ca2000000000000000000000', 'client-a');
  const clientB = makeClient('cb2000000000000000000000', 'client-b');
  // Both clients have user-owned workflows turned on (WP-62); a test may turn them off.
  [clientA, clientB].forEach((client) => client.settings.push({ ...USER_WORKFLOWS_ON_SETTING }));
  setUserWorkflowsSwitchLookup(userWorkflowsSwitchFromClients([clientA, clientB]));
  const users = makeUsers(clientA, clientB);
  const audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };

  const teams: Record<string, string[]> = {
    [IDS.T1]: [users.alice._id, users.dave._id],
    [IDS.T2]: [users.bob._id],
    [IDS.TB]: [users.adminB._id],
  };
  const teamOrganization: Record<string, string> = { [IDS.T1]: IDS.O1, [IDS.T2]: IDS.O1, [IDS.TB]: IDS.OB };
  const units: Record<string, { organizationId: string; members: string[] }> = {
    [IDS.U1]: { organizationId: IDS.O1, members: [] },
    [IDS.U2]: { organizationId: IDS.O1, members: [] },
  };
  const organizations: Record<string, { activeClients: string[] }> = {
    [IDS.O1]: { activeClients: [clientA.key] },
    [IDS.O2]: { activeClients: [clientA.key] },
    [IDS.OB]: { activeClients: [clientB.key] },
  };

  const findTeamIds = async (userId: string) =>
    Object.entries(teams).filter(([, members]) => members.includes(userId)).map(([id]) => id);
  const findBusinessUnits = async (userId: string) =>
    Object.entries(units).filter(([, unit]) => unit.members.includes(userId))
      .map(([businessUnitId, unit]) => ({ businessUnitId, organizationId: unit.organizationId }));

  setWorkflowSharingLookups({
    findOrganizations: async (ids) => ids.filter((id) => organizations[id])
      .map((id) => ({ id, activeClients: organizations[id].activeClients, deniedClients: [] })),
    findBusinessUnits: async (ids) => ids.filter((id) => units[id])
      .map((id) => ({ id, organizationId: units[id].organizationId })),
    findTeams: async (ids) => ids.filter((id) => teams[id]).map((id) => ({ id, organizationId: teamOrganization[id] })),
    findUsers: async (ids) => Object.values(users).filter((user) => ids.includes(user._id))
      .map((user) => ({ id: user._id, deleted: user.deleted === true, memberships: user.memberships })),
  });

  const runner = new ServiceTestRunner();
  runner.workflows.push({ ...PLATFORM_WORKFLOW } as any);
  let tick = 0;
  const base = Date.UTC(2026, 11, 13, 9, 0, 0);
  const definitions = new UserWorkflowDefinitions(runner, {
    model,
    now: () => new Date(base + 1000 * tick++),
    syncIntervalMs: 0,
    catalogRoot: null,
  });
  runner.definitions = definitions;

  const contextFor = (user: ITestUser | null, client: ITestClient = clientA): any => {
    const context: any = {
      user,
      partner: client,
      log: jest.fn(),
      warn: jest.fn(),
      colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
      hasRole: (role: string) => (user?.memberships || []).some((m) =>
        m.enabled !== false && m.clientId === client._id && m.roles.includes(role)),
    };
    context.getService = (id: string) => {
      if (id === WORKFLOW_ACCESS_SERVICE_ID) {
        return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds, findBusinessUnits }, context);
      }
      if (id === 'core.ReactoryAuditService@1.0.0') return audit;
      if (id === 'core.UserService@1.0.0') {
        return { findUserById: async (userId: string) => Object.values(users).find((u) => u._id === userId) ?? null };
      }
      if (id === 'core.ReactoryWorkflowService@1.0.0') return serviceForContext(context);
      return undefined;
    };
    return context;
  };

  const serviceForContext = (context: any) => {
    const service = new ReactoryWorkflowService({}, context);
    (service as any).workflowRunner = runner;
    return service;
  };

  return {
    clientA,
    clientB,
    users,
    runner,
    definitions,
    teams,
    audit,
    contextFor,
    serviceFor: (user, client = clientA) => serviceForContext(contextFor(user, client)),
    auditEvents: (action) => audit.logAuditEvent.mock.calls
      .map(([event]: any[]) => event)
      .filter((event: any) => !action || event.action === action),
    setLimits: (client, data) => {
      client.settings = client.settings.filter((setting) => setting.name !== 'workflow.definitions.limits');
      client.settings.push({ name: 'workflow.definitions.limits', data });
    },
    stop: () => {
      setWorkflowSharingLookups(null);
      setUserWorkflowsSwitchLookup(null);
    },
  };
}
