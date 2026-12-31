/**
 * The world the access matrix runs in (WP-62).
 *
 * Real: the workflow service, `core.WorkflowAccessService`, the definition
 * store and the runner's loader over an in-memory model, the scheduler and
 * the database schedule store over an in-memory model, the lifecycle manager
 * over a MongoDB-shaped instance provider, the keychain service with real
 * encryption over an in-memory model, and the per-client switch for
 * user-owned workflows read from the clients' settings. Stand-ins: the runner
 * around them (a registry, a recorded `startWorkflow` and run controls), the
 * organisation, business unit, team and user reads, the audit service, cron.
 *
 * The test file must mock `node-cron` with the scheduler tests' `fakeCron`,
 * and the logger.
 *
 * Principals, in client A unless named (see `PRINCIPALS`):
 * anon (not signed in), user (no workflow role), author (WORKFLOW_AUTHOR),
 * owner (author, owns every user-owned resource, and belongs to O1, U2 and
 * T1, which it shares with), sharedUser (named in the
 * shared workflow), sharedTeam (in team T1, which it names), sharedOrg (member
 * of organisation O1, which it names), sharedUnit (member of business unit U2,
 * which the unit-shared workflow names), operator (WORKFLOW_OPERATOR), admin
 * (WORKFLOW_ADMIN), adminB (ADMIN, WORKFLOW_ADMIN and WORKFLOW_AUTHOR of
 * client B, acting there), platform (SYSADMIN on the user document, USER in
 * client A).
 *
 * Step approval (WP-37): one pending request, for a privileged step of the
 * owner's shared workflow in a run by `sharedUser`. Its run waits on it and is
 * kept apart from the four runs the run doors use.
 */
import crypto from 'crypto';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import ReactoryWorkflowService from '../../ReactoryWorkflowService';
import { setWorkflowSharingLookups } from '../../userDefinitionSharing';
import { selectWorkflowByName } from '../../workflowAccess';
import { setOwnerSecretNameLookup } from '../../ownedSchedules';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../../workflow/access/WorkflowAccessService';
import { UserWorkflowDefinitions } from '../../../../workflow/definitions/UserWorkflowDefinitions';
import { createInMemoryWorkflowDefinitionModel } from '../../../../workflow/definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { FakeDefinitionRunner } from '../../../../workflow/definitions/__tests__/support/runnerScenarios';
import {
  setUserWorkflowsSwitchLookup,
  USER_WORKFLOWS_SETTING_NAME,
  userWorkflowsSwitchFromClients,
} from '../../../../workflow/definitions/userWorkflowsSwitch';
import { WorkflowScheduler } from '../../../../workflow/Scheduler/Scheduler';
import { MongoScheduleStore } from '../../../../workflow/Scheduler/MongoScheduleStore';
import { loadScheduleOwner, resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../../../../workflow/Scheduler/scheduleOwner';
import { FakeFileScheduleStore, createClock } from '../../../../workflow/Scheduler/__tests__/support/fakes';
import {
  createInMemorySchedulerLockModel,
  createInMemoryWorkflowScheduleModel,
} from '../../../../workflow/Scheduler/__tests__/support/inMemoryScheduleModels';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../../../workflow/YamlFlow/execution/WorkflowIdentity';
import { WorkflowLifecycleManager } from '../../../../workflow/LifecycleManager/LifecycleManager';
import { fakeMongoInstanceProvider, IFakeInstanceDoc } from '../../../../workflow/LifecycleManager/__tests__/support/fakeMongoInstanceProvider';
import UserKeychainService from '../../../Keychain/UserKeychainService';
import { configureStepApprovals, getStepApprovals } from '../../../../workflow/approvals/runtime';
import { StepApprovalService } from '../../../../workflow/approvals/StepApprovalService';
import { InMemoryStepApprovalStore } from '../../../../workflow/approvals/__tests__/support/InMemoryStepApprovalStore';
import { STEP_APPROVAL_EVENT } from '../../../../workflow/approvals/types';
import { createInMemoryUserSecretModel } from '../../../Keychain/__tests__/support/inMemoryUserSecretModel';

export const PRINCIPALS = [
  'anon', 'user', 'author', 'owner', 'sharedUser', 'sharedTeam', 'sharedOrg', 'sharedUnit',
  'operator', 'admin', 'adminB', 'platform',
] as const;
export type PrincipalName = typeof PRINCIPALS[number];

export interface IMatrixClient {
  _id: string;
  key: string;
  applicationRoles: string[];
  settings: Array<{ name: string; data: any }>;
  getSetting(name: string, defaultValue?: any): { data: any };
}

const makeClient = (_id: string, key: string): IMatrixClient => ({
  _id,
  key,
  applicationRoles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR', 'WORKFLOW_AUTHOR'],
  settings: [],
  getSetting(name: string, defaultValue: any = null) {
    return this.settings.find((setting: { name: string }) => setting.name === name) || { data: defaultValue };
  },
});

export const IDS = {
  O1: 'b62000000000000000000001',
  O2: 'b62000000000000000000002',
  U2: 'b62000000000000000000012',
  T1: 'b62000000000000000000021',
};

interface IMatrixUser {
  _id: string;
  email: string;
  roles: string[];
  memberships: Array<{ clientId: string; organizationId: string | null; businessUnitId: string | null; roles: string[]; enabled: boolean }>;
}

const member = (client: IMatrixClient, roles: string[], organizationId: string | null = null, businessUnitId: string | null = null) =>
  ({ clientId: client._id, organizationId, businessUnitId, roles, enabled: true });

const PLATFORM_ROLES = ['SYSADMIN', 'SYSTEM'];

/** `User.hasRole` for the current client, at client level, as the resolvers' `@roles` gate checks it. */
const hasRoleIn = (user: IMatrixUser | null, client: IMatrixClient, role: string): boolean => {
  if (!user) return false;
  if (user.memberships.length === 0) return user.roles.includes(role);
  if (PLATFORM_ROLES.includes(role) && user.roles.includes(role)) return true;
  return user.memberships.some((m) => m.enabled !== false && m.clientId === client._id
    && m.organizationId === null && m.businessUnitId === null && m.roles.includes(role));
};

/** A workflow of safe steps and no declared secrets. The store sets nameSpace, name and version. */
const MATRIX_YAML = `nameSpace: anything
name: anything
version: 1.0.0
steps:
  - id: greet
    type: log
    config:
      message: hello
`;

/** Registry entries for the two platform workflows. */
const platformWorkflows = () => [
  // No roles: the legacy default (decision D8) lets any signed-in user view and start it.
  { nameSpace: 'core', name: 'Open', version: '1.0.0', category: 'workflow', component: { id: 'core.Open@1.0.0' } },
  // Locked like the shipped administrative workflows.
  { nameSpace: 'core', name: 'Locked', version: '1.0.0', category: 'workflow', roles: ['ADMIN', 'WORKFLOW_ADMIN', 'SYSADMIN', 'SYSTEM'], component: { id: 'core.Locked@1.0.0' } },
];

/** The runner stand-in: the loader's registration rules plus what the service and router call. */
export class MatrixRunner extends FakeDefinitionRunner {
  readonly context: any = {};
  definitions: UserWorkflowDefinitions | null = null;
  lifecycleManager: WorkflowLifecycleManager | null = null;
  scheduler: WorkflowScheduler | null = null;
  readonly startWorkflow = jest.fn(async () => 'instance-new');
  readonly pauseWorkflowInstance = jest.fn(async () => undefined);
  readonly resumeWorkflowInstance = jest.fn(async () => undefined);
  readonly cancelWorkflowInstance = jest.fn(async () => undefined);
  readonly publishEvent = jest.fn(async () => undefined);
  readonly recordWorktreeSalvage = jest.fn(async (instanceId: string) => ({ instanceId }));
  readonly acknowledgeWorktreeSalvage = jest.fn(async (instanceId: string) => ({ instanceId }));

  isInitialized() { return true; }

  async initialize() { /* already */ }

  getWorkflowByName(nameSpace: string, name: string, version?: string) {
    return selectWorkflowByName(this.workflows as any[], nameSpace, name, version);
  }

  getWorkflowWithId(id: string) {
    return this.workflows.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id);
  }

  getLifecycleManager() { return this.lifecycleManager; }

  getWorkflowInstance(): any { return undefined; }

  getScheduler(): any { return this.scheduler; }

  /** Echoes the version asked for, so a caller can tell a visible workflow's status from an unknown one's. */
  getConfiguration(workflowId: string, version?: string): any { return version ? { workflowId, version, enabled: true } : undefined; }

  getAllWorkflowInstances(): any[] { return this.lifecycleManager?.getAllWorkflowInstances?.() ?? []; }

  getUserDefinitions() { return this.definitions; }

  getAllErrorStats() { return new Map(); }

  getConfigurationStats() { return { totalConfigurations: 0 }; }

  getSecurityStats() {
    return { authenticatedRequests: 0, unauthorizedAttempts: 0, permissionDenials: 0, activePermissions: [] as any[], securityEvents: [] as any[] };
  }

  getConfigurationManager() {
    return { getAllConfigurations: () => new Map(), validateConfiguration: () => ({ isValid: true, errors: [] as any[], warnings: [] as any[] }) };
  }
}

export interface IAccessMatrixWorld {
  clientA: IMatrixClient;
  clientB: IMatrixClient;
  users: Record<Exclude<PrincipalName, 'anon'>, IMatrixUser>;
  runner: MatrixRunner;
  scheduleStore: MongoScheduleStore;
  runs: IFakeInstanceDoc[];
  audit: { logAuditEvent: jest.Mock; queryAuditLogs: jest.Mock };
  /** Ids of the resources, filled by `seed`. */
  ids: {
    ownerNamespace: string;
    personalScheduleId: string;
    secretName: string;
    /** A pending step approval request (WP-37): the owner's shared workflow, a run by `sharedUser`. */
    approvalRequestId: string;
  };
  /** The step approval requests (WP-37). */
  approvals: InMemoryStepApprovalStore;
  /** The user and client a principal acts as. */
  userOf(principal: PrincipalName): IMatrixUser | null;
  clientOf(principal: PrincipalName): IMatrixClient;
  contextFor(principal: PrincipalName): any;
  serviceFor(principal: PrincipalName): ReactoryWorkflowService;
  /** Turn user-owned workflows on or off in both clients. */
  setUserWorkflows(enabled: boolean): void;
  /** The owner's secret as stored now (metadata only). */
  ownerSecret(): Promise<{ name: string; description?: string | null } | undefined>;
  auditEvents(action?: string): any[];
  stop(): Promise<void>;
}

const switchSetting = (enabled: boolean) => ({ name: USER_WORKFLOWS_SETTING_NAME, data: { enabled } });

export interface ICreateAccessMatrixWorldOptions {
  /**
   * Asked once, before the world installs its process-wide lookups: false
   * when the row building it has been finished, and then nothing is built.
   */
  isCurrent?: () => boolean;
}

/** The world whose process-wide lookups are installed now. */
let installedBy: symbol | null = null;

/**
 * Builds and seeds the world: the owner's three workflows (private, shared
 * with a user, a team and an organisation, shared with a business unit),
 * four runs, the owner's personal schedule on the private workflow, and the
 * owner's keychain secret. User-owned workflows are on in both clients.
 */
export async function createAccessMatrixWorld(options: ICreateAccessMatrixWorldOptions = {}): Promise<IAccessMatrixWorld> {
  if (options.isCurrent && !options.isCurrent()) throw new Error('The row building this world has finished');
  const clientA = makeClient('ca6230000000000000000000', 'client-a');
  const clientB = makeClient('cb6230000000000000000000', 'client-b');
  const clients = [clientA, clientB];

  const users: IAccessMatrixWorld['users'] = {
    user: { _id: 'a62300000000000000000001', email: 'user@example.test', roles: [], memberships: [member(clientA, ['USER'])] },
    author: { _id: 'a62300000000000000000002', email: 'author@example.test', roles: [], memberships: [member(clientA, ['USER', 'WORKFLOW_AUTHOR'])] },
    // Belongs to what it shares with: a non-administrator may share only with organisations, units and teams of their own.
    owner: {
      _id: 'a62300000000000000000003', email: 'owner@example.test', roles: [],
      memberships: [member(clientA, ['USER', 'WORKFLOW_AUTHOR']), member(clientA, ['USER'], IDS.O1), member(clientA, ['USER'], IDS.O2, IDS.U2)],
    },
    sharedUser: { _id: 'a62300000000000000000004', email: 'shared-user@example.test', roles: [], memberships: [member(clientA, ['USER'])] },
    sharedTeam: { _id: 'a62300000000000000000005', email: 'shared-team@example.test', roles: [], memberships: [member(clientA, ['USER'])] },
    sharedOrg: {
      _id: 'a62300000000000000000006', email: 'shared-org@example.test', roles: [],
      memberships: [member(clientA, ['USER']), member(clientA, ['USER'], IDS.O1)],
    },
    sharedUnit: {
      _id: 'a62300000000000000000007', email: 'shared-unit@example.test', roles: [],
      memberships: [member(clientA, ['USER']), member(clientA, ['USER'], IDS.O2, IDS.U2)],
    },
    operator: { _id: 'a62300000000000000000008', email: 'operator@example.test', roles: [], memberships: [member(clientA, ['USER', 'WORKFLOW_OPERATOR'])] },
    admin: { _id: 'a62300000000000000000009', email: 'admin@example.test', roles: [], memberships: [member(clientA, ['USER', 'WORKFLOW_ADMIN'])] },
    adminB: {
      _id: 'a6230000000000000000000a', email: 'admin-b@example.test', roles: [],
      memberships: [member(clientB, ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_AUTHOR'])],
    },
    platform: { _id: 'a6230000000000000000000b', email: 'platform@example.test', roles: ['SYSADMIN'], memberships: [member(clientA, ['USER'])] },
  };
  const allUsers = () => Object.values(users);
  const teams: Record<string, string[]> = { [IDS.T1]: [users.sharedTeam._id, users.owner._id] };
  const units: Record<string, { organizationId: string; members: string[] }> = { [IDS.U2]: { organizationId: IDS.O2, members: [] } };
  const organizations: Record<string, string[]> = { [IDS.O1]: [clientA.key], [IDS.O2]: [clientA.key] };

  const findTeamIds = async (userId: string) => Object.entries(teams).filter(([, members]) => members.includes(userId)).map(([id]) => id);
  const findBusinessUnits = async (userId: string) => Object.entries(units).filter(([, unit]) => unit.members.includes(userId))
    .map(([businessUnitId, unit]) => ({ businessUnitId, organizationId: unit.organizationId }));
  const findBusinessUnitOrganizations = async (ids: string[]) =>
    Object.fromEntries(ids.filter((id) => units[id]).map((id) => [id, units[id].organizationId]));

  // Every lookup below is installed before the first await, so no other world
  // can install its own in between.
  const token = Symbol('access matrix world');
  installedBy = token;
  setWorkflowSharingLookups({
    findOrganizations: async (ids) => ids.filter((id) => organizations[id]).map((id) => ({ id, activeClients: organizations[id], deniedClients: [] })),
    findBusinessUnits: async (ids) => ids.filter((id) => units[id]).map((id) => ({ id, organizationId: units[id].organizationId })),
    findTeams: async (ids) => ids.filter((id) => teams[id]).map((id) => ({ id, organizationId: IDS.O1 })),
    findUsers: async (ids) => allUsers().filter((u) => ids.includes(u._id)).map((u) => ({ id: u._id, deleted: false, memberships: u.memberships })),
  });
  setWorkflowIdentityLoaders({
    findUserById: async (id: string) => (allUsers().find((u) => u._id === id) as any) ?? null,
    findUserByEmail: async (email: string) => (allUsers().find((u) => u.email === email) as any) ?? null,
    findClientByKey: async (key: string) => (clients.find((c) => c.key === key) as any) ?? null,
  });
  setScheduleOwnerLookups({ findTeamIds, findBusinessUnits });
  setUserWorkflowsSwitchLookup(userWorkflowsSwitchFromClients(clients));
  // Step approvals (WP-37), installed with the other process-wide lookups.
  const approvals = new InMemoryStepApprovalStore();
  /** The run that waits on the seeded approval request, apart from the four runs above. */
  const approvalRun: any = { id: 'run-approval', status: 0, tenantId: null as string | null, executionPointers: [] as any[] };

  const audit = {
    logAuditEvent: jest.fn(async (params: unknown) => params),
    queryAuditLogs: jest.fn(async () => ({ logs: [] as any[], total: 0 })),
  };

  // Keychain.
  const secretModel = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const keychainFor = (context: any) => new UserKeychainService({ model: secretModel as any, keyring, auditService: audit }, context);
  setOwnerSecretNameLookup(async (ownerId, clientId) =>
    (await keychainFor({ user: { _id: ownerId }, partner: { _id: clientId } }).list()).map((secret) => secret.name));

  // Runner, definitions, scheduler, runs.
  const runner = new MatrixRunner();
  const approvalService = new StepApprovalService({
    store: approvals,
    publish: async (eventName, eventKey, eventData, tenantId) => (runner.publishEvent as jest.Mock)(eventName, eventKey, eventData, undefined, tenantId || undefined),
    loadInstance: async (instanceId) => (instanceId === approvalRun.id ? approvalRun : null),
    promotionHolds: async () => true,
    loadPrincipal: async (userId, clientKey) => {
      try {
        return (await loadScheduleOwner({ ownerId: userId, clientId: null, clientKey })).principal;
      } catch {
        return null;
      }
    },
    describeUser: async (userId) => ({ email: allUsers().find((u) => u._id === userId)?.email ?? null, name: null }),
    audit,
  });
  // Still before the first await: no other world installs in between.
  configureStepApprovals(approvalService);
  platformWorkflows().forEach((workflow) => runner.workflows.push(workflow as any));
  let tick = 0;
  const base = Date.UTC(2026, 11, 30, 9, 0, 0);
  runner.definitions = new UserWorkflowDefinitions(runner, {
    model: createInMemoryWorkflowDefinitionModel() as any,
    now: () => new Date(base + 1000 * tick++),
    syncIntervalMs: 0,
    catalogRoot: null,
  });
  const clock = createClock(new Date('2026-12-30T08:00:30.000Z'));
  const scheduleStore = new MongoScheduleStore({ model: createInMemoryWorkflowScheduleModel(), now: clock.now });
  runner.scheduler = new WorkflowScheduler(runner as any, {
    fileStore: new FakeFileScheduleStore(),
    databaseStore: scheduleStore,
    lockModel: createInMemorySchedulerLockModel(),
    firingCheck: async () => ({ allow: true }),
    onScheduleDisabled: jest.fn(async () => undefined),
    syncIntervalMs: 0,
    now: clock.now,
    podId: 'pod-1',
  });
  await runner.scheduler.initialize();

  const ownerNamespace = `user-${users.owner._id}`;

  const identity = (user: IMatrixUser) => ({ userId: user._id, userEmail: user.email, partnerKey: clientA.key });
  const run = (id: string, workflowDefinitionId: string, user: IMatrixUser): IFakeInstanceDoc => ({
    _id: id,
    workflowDefinitionId,
    version: '1.0.0',
    status: 0,
    createTime: new Date(Date.UTC(2026, 11, 30, 8, 0)),
    tenantId: clientA.key,
    data: { inputs: { note: `${id}-input` }, __identity: identity(user) },
    // One step waiting for an event keyed by the run, for the signal door.
    executionPointers: [{ id: `${id}-wait`, stepId: 1, stepName: 'wait', eventName: 'matrix.event', eventKey: id, eventPublished: false, active: true }],
  });
  const runs: IFakeInstanceDoc[] = [
    run('run-open', 'core.Open@1.0.0', users.user),
    run('run-locked', 'core.Locked@1.0.0', users.admin),
    run('run-private', `${ownerNamespace}.Private@1.0.0`, users.owner),
    run('run-shared', `${ownerNamespace}.Shared@1.0.0`, users.sharedUser),
  ];
  const provider: any = fakeMongoInstanceProvider(runs);
  provider.deleteWorkflowInstance = jest.fn(async (id: string) => {
    const index = runs.findIndex((doc) => doc._id === id);
    if (index < 0) return false;
    runs.splice(index, 1);
    return true;
  });
  provider.deleteWorkflowInstances = jest.fn(async (ids: string[]) => {
    let deleted = 0;
    for (const id of ids || []) if (await provider.deleteWorkflowInstance(id)) deleted += 1;
    return deleted;
  });
  runner.lifecycleManager = new WorkflowLifecycleManager();
  runner.lifecycleManager.setPersistence(provider);
  // The runs this server is tracking in memory: the same four.
  (runner.lifecycleManager as any).getAllWorkflowInstances = () => runs.map((doc) => ({
    id: doc._id, workflowId: doc.workflowDefinitionId, tenantId: doc.tenantId, data: doc.data, status: 'RUNNING',
  }));

  const userOf = (principal: PrincipalName): IMatrixUser | null => (principal === 'anon' ? null : users[principal]);
  const clientOf = (principal: PrincipalName): IMatrixClient => (principal === 'adminB' ? clientB : clientA);

  const serviceForContext = (context: any) => {
    const service = new ReactoryWorkflowService({ scheduleStore, now: clock.now }, context);
    (service as any).workflowRunner = runner;
    return service;
  };

  const contextFor = (principal: PrincipalName): any => {
    const user = userOf(principal);
    const client = clientOf(principal);
    const context: any = {
      user,
      partner: client,
      log: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      error: jest.fn(),
      colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
      hasRole: (role: string) => hasRoleIn(user, client, role),
    };
    context.getService = (id: string) => {
      if (id === WORKFLOW_ACCESS_SERVICE_ID) {
        return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds, findBusinessUnits, findBusinessUnitOrganizations }, context);
      }
      if (id === 'core.ReactoryAuditService@1.0.0') return audit;
      if (id === 'core.ReactoryWorkflowService@1.0.0') return serviceForContext(context);
      if (id === 'core.UserKeychainService@1.0.0') return keychainFor(context);
      if (id === 'core.UserService@1.0.0') return { findUserById: async (userId: string) => allUsers().find((u) => u._id === userId) ?? null };
      return undefined;
    };
    return context;
  };

  const setUserWorkflows = (enabled: boolean) => {
    clients.forEach((client) => {
      client.settings = client.settings.filter((setting) => setting.name !== USER_WORKFLOWS_SETTING_NAME);
      client.settings.push(switchSetting(enabled));
    });
  };
  setUserWorkflows(true);

  // Seed, as the owner.
  const owner = serviceForContext(contextFor('owner'));
  const publish = async (name: string, access: any) => {
    await owner.createUserWorkflow({ name, yaml: MATRIX_YAML } as any);
    if (access) await owner.setUserWorkflowAccess(ownerNamespace, name, access);
    const result: any = await owner.publishUserWorkflow(ownerNamespace, name);
    if (!result?.published) throw new Error(`Seeding ${name} failed: ${JSON.stringify(result?.problems)}`);
  };
  await publish('Private', null);
  await publish('Shared', { visibility: 'SHARED', users: [users.sharedUser._id], teams: [IDS.T1], organizations: [IDS.O1] });
  await publish('SharedUnit', { visibility: 'SHARED', businessUnits: [IDS.U2] });
  const schedule: any = await owner.createWorkflowSchedule({
    kind: 'personal',
    name: 'Owner report',
    workflow: { id: `${ownerNamespace}.Private` },
    schedule: { cron: '0 2 * * *' },
    properties: { audience: 'me' },
  } as any);
  const approvalRequest = await approvalService.request({
    instanceId: approvalRun.id,
    executionId: 'run-approval-probe',
    tenantId: clientA.key,
    clientKey: clientA.key,
    workflow: { nameSpace: ownerNamespace, name: 'Shared', version: '1.0.0', contentHash: 'c'.repeat(64) },
    ownerId: users.owner._id,
    starterId: users.sharedUser._id,
    step: { id: 'probe', type: 'custom' },
    fingerprint: 'f'.repeat(64),
    view: { configuration: { said: 'hello' }, truncated: false },
    privilegedSteps: [{ id: 'probe', type: 'custom' }],
  });
  approvalRun.executionPointers.push({
    id: 'run-approval-probe', stepName: 'probe', eventName: STEP_APPROVAL_EVENT, eventKey: approvalRequest.id, eventPublished: false, active: false, status: 5,
  });
  const secretName = 'report.token';
  await keychainFor(contextFor('owner')).set(secretName, `seed-${crypto.randomBytes(12).toString('hex')}`, 'seeded');
  audit.logAuditEvent.mockClear();
  runner.startWorkflow.mockClear();

  return {
    clientA,
    clientB,
    users,
    runner,
    scheduleStore,
    runs,
    audit,
    ids: { ownerNamespace, personalScheduleId: schedule.id, secretName, approvalRequestId: approvalRequest.id },
    approvals,
    userOf,
    clientOf,
    contextFor,
    serviceFor: (principal) => serviceForContext(contextFor(principal)),
    setUserWorkflows,
    ownerSecret: async () => (await keychainFor(contextFor('owner')).list()).find((secret) => secret.name === secretName),
    auditEvents: (action) => audit.logAuditEvent.mock.calls.map(([event]: any[]) => event)
      .filter((event: any) => !action || event.action === action),
    stop: async () => {
      await runner.scheduler?.stop();
      await runner.lifecycleManager?.stop();
      // Another world's lookups are left alone.
      if (installedBy !== token) return;
      installedBy = null;
      setWorkflowSharingLookups(null);
      resetWorkflowIdentityLoaders();
      resetScheduleOwnerLookups();
      setOwnerSecretNameLookup(null);
      setUserWorkflowsSwitchLookup(null);
      if (getStepApprovals() === approvalService) configureStepApprovals(null);
    },
  };
}
