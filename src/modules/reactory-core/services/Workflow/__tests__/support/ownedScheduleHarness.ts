/**
 * A world for testing owned schedules through ReactoryWorkflowService.
 *
 * Real: the workflow service, `core.WorkflowAccessService`, the scheduler
 * (`WorkflowScheduler`, with a cron that only fires when a test says so), the
 * database schedule store (`MongoScheduleStore`) over the model the caller
 * gives (in memory, or MongoDB), and the keychain service with real encryption
 * over an in-memory model. Stand-ins: the workflow runner (a registry and a
 * recorded `startWorkflow`), the file schedule folder, the slot lock and the
 * audit service.
 *
 * The test file must mock `node-cron` with `support/fakes` from the scheduler
 * tests, and the logger.
 *
 * Callers, all in client A unless named otherwise:
 * - Alice and Bob: users with the REPORTER role, which the Report and Billing
 *   workflows are locked to, so both may schedule them;
 * - Carol: a user without REPORTER;
 * - an operator (WORKFLOW_OPERATOR, also a REPORTER);
 * - a workflow administrator of client A;
 * - an administrator of client B, who is also a REPORTER there.
 */
import crypto from 'crypto';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import ReactoryWorkflowService from '../../ReactoryWorkflowService';
import { selectWorkflowByName } from '../../workflowAccess';
import { setOwnerSecretNameLookup } from '../../ownedSchedules';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../../workflow/access/WorkflowAccessService';
import { WorkflowScheduler } from '../../../../workflow/Scheduler/Scheduler';
import { MongoScheduleStore } from '../../../../workflow/Scheduler/MongoScheduleStore';
import { resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../../../../workflow/Scheduler/scheduleOwner';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../../../workflow/YamlFlow/execution/WorkflowIdentity';
import { FakeFileScheduleStore, createClock } from '../../../../workflow/Scheduler/__tests__/support/fakes';
import { createInMemorySchedulerLockModel } from '../../../../workflow/Scheduler/__tests__/support/inMemoryScheduleModels';
import UserKeychainService from '../../../Keychain/UserKeychainService';
import { createInMemoryUserSecretModel } from '../../../Keychain/__tests__/support/inMemoryUserSecretModel';
import {
  setUserWorkflowsSwitchLookup,
  USER_WORKFLOWS_ON_SETTING,
  userWorkflowsSwitchFromClients,
} from '../../../../workflow/definitions/userWorkflowsSwitch';

export interface ITestClient {
  _id: string;
  key: string;
  settings: Array<{ name: string; data: any }>;
  getSetting(name: string, defaultValue?: any, create?: boolean): { data: any };
}

export const makeClient = (_id: string, key: string): ITestClient => ({
  _id,
  key,
  settings: [],
  getSetting(name: string, defaultValue: any = null) {
    return this.settings.find((setting: { name: string }) => setting.name === name) || { data: defaultValue };
  },
});

const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});

export interface ITestUser {
  _id: string;
  email: string;
  deleted?: boolean;
  roles?: string[];
  memberships: ReturnType<typeof membership>[];
}

/** Every caller, built fresh for each test so a test may change them. */
export const makeUsers = (clientA: ITestClient, clientB: ITestClient) => ({
  alice: { _id: 'a10000000000000000000001', email: 'alice@example.test', memberships: [membership(clientA, ['USER', 'REPORTER'])] } as ITestUser,
  bob: { _id: 'a10000000000000000000002', email: 'bob@example.test', memberships: [membership(clientA, ['USER', 'REPORTER'])] } as ITestUser,
  carol: { _id: 'a10000000000000000000003', email: 'carol@example.test', memberships: [membership(clientA, ['USER'])] } as ITestUser,
  operator: { _id: 'a10000000000000000000004', email: 'operator@example.test', memberships: [membership(clientA, ['USER', 'REPORTER', 'WORKFLOW_OPERATOR'])] } as ITestUser,
  wfAdmin: { _id: 'a10000000000000000000005', email: 'wf-admin@example.test', memberships: [membership(clientA, ['USER', 'WORKFLOW_ADMIN'])] } as ITestUser,
  adminB: { _id: 'a10000000000000000000006', email: 'admin-b@example.test', memberships: [membership(clientB, ['USER', 'REPORTER', 'WORKFLOW_ADMIN'])] } as ITestUser,
});

/**
 * Registered workflows. Code workflows (no YAML file), so their role lock is
 * the registration's `roles`. Billing declares a secret it requires.
 */
export const makeRegistry = () => [
  { nameSpace: 'team', name: 'Report', version: '1.0.0', category: 'workflow', roles: ['REPORTER'], component: { id: 'team.Report@1.0.0' } },
  { nameSpace: 'team', name: 'Report', version: '1.1.0', category: 'workflow', roles: ['REPORTER'], component: { id: 'team.Report@1.1.0' } },
  {
    nameSpace: 'team', name: 'Billing', version: '1.0.0', category: 'workflow', roles: ['REPORTER'],
    props: { secrets: [{ name: 'billing.key', description: 'Billing API key' }, { name: 'billing.optional', required: false }] },
    component: { id: 'team.Billing@1.0.0' },
  },
  // Any user may view and start it (the legacy default), but not schedule it.
  { nameSpace: 'core', name: 'Open', version: '1.0.0', category: 'workflow', component: { id: 'core.Open@1.0.0' } },
  // Administrators only.
  { nameSpace: 'core', name: 'Locked', version: '1.0.0', category: 'workflow', roles: ['ADMIN'], component: { id: 'core.Locked@1.0.0' } },
];

/** A platform schedule file, for the Report workflow. */
export const PLATFORM_SCHEDULE = {
  id: 'nightly-report',
  name: 'Nightly report',
  workflow: { id: 'team.Report@1.0.0', nameSpace: 'team', version: '1.0.0' },
  schedule: { cron: '0 2 * * *', enabled: true },
  properties: { audience: 'operations' },
};

export interface IOwnedScheduleWorld {
  clientA: ITestClient;
  clientB: ITestClient;
  users: ReturnType<typeof makeUsers>;
  registry: any[];
  runner: any;
  files: FakeFileScheduleStore;
  store: MongoScheduleStore;
  scheduler: WorkflowScheduler;
  clock: ReturnType<typeof createClock>;
  audit: { logAuditEvent: jest.Mock };
  /** The service as `user` sees it in `client` (default client A). */
  serviceFor(user: ITestUser | null, client?: ITestClient): ReactoryWorkflowService;
  contextFor(user: ITestUser | null, client?: ITestClient): any;
  /** Put a secret in a user's keychain. */
  setSecret(user: ITestUser, client: ITestClient, name: string, value: string): Promise<void>;
  /** A random test value, so nothing in the source is a real secret. */
  secretValue(prefix: string): string;
  /** Audit events recorded so far, by action. */
  auditEvents(action?: string): any[];
  stop(): Promise<void>;
}

/**
 * Build the world over a schedule model (in memory or MongoDB). Call `stop`
 * after each test.
 */
export async function createOwnedScheduleWorld(scheduleModel: any): Promise<IOwnedScheduleWorld> {
  const clientA = makeClient('ca1000000000000000000000', 'client-a');
  const clientB = makeClient('cb1000000000000000000000', 'client-b');
  const clients = [clientA, clientB];
  // Both clients have user-owned workflows turned on (WP-62).
  clients.forEach((client) => client.settings.push({ ...USER_WORKFLOWS_ON_SETTING }));
  setUserWorkflowsSwitchLookup(userWorkflowsSwitchFromClients(clients));
  const users = makeUsers(clientA, clientB);
  const allUsers = () => Object.values(users);
  const registry = makeRegistry();
  const clock = createClock(new Date('2026-12-01T08:00:30.000Z'));
  const audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };

  setWorkflowIdentityLoaders({
    findUserById: async (id: string) => (allUsers().find((user) => user._id === id) as any) ?? null,
    findUserByEmail: async (email: string) => (allUsers().find((user) => user.email === email) as any) ?? null,
    findClientByKey: async (key: string) => (clients.find((client) => client.key === key) as any) ?? null,
  });
  setScheduleOwnerLookups({ findTeamIds: async () => [], findBusinessUnits: async () => [] });

  const secretModel = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const keychainFor = (userId: string, clientId: string) =>
    new UserKeychainService({ model: secretModel as any, keyring, auditService: audit }, { user: { _id: userId }, partner: { _id: clientId } } as any);
  setOwnerSecretNameLookup(async (ownerId, clientId) => (await keychainFor(ownerId, clientId).list()).map((secret) => secret.name));

  const store = new MongoScheduleStore({ model: scheduleModel, now: clock.now });
  const files = new FakeFileScheduleStore();
  files.save(PLATFORM_SCHEDULE as any);

  const runner: any = {
    context: {},
    isInitialized: () => true,
    initialize: jest.fn(),
    getRegisteredWorkflows: () => [...registry],
    getWorkflowByName: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry as any[], nameSpace, name, version),
    getWorkflowWithId: (id: string) => registry.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id),
    getLifecycleManager: () => ({ getInstancesByWorkflowId: (): any[] => [], getAllWorkflowInstances: (): any[] => [] }),
    getAllWorkflowInstances: (): any[] => [],
    getConfiguration: (): undefined => undefined,
    startWorkflow: jest.fn(async () => 'instance-1'),
  };
  const scheduler = new WorkflowScheduler(runner, {
    fileStore: files,
    databaseStore: store,
    lockModel: createInMemorySchedulerLockModel(),
    firingCheck: async () => ({ allow: true }),
    onScheduleDisabled: jest.fn(async () => undefined),
    syncIntervalMs: 0,
    now: clock.now,
    podId: 'pod-1',
  });
  runner.getScheduler = () => scheduler;
  await scheduler.initialize();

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
        return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] }, context);
      }
      if (id === 'core.ReactoryAuditService@1.0.0') return audit;
      if (id === 'core.ReactoryWorkflowService@1.0.0') return serviceForContext(context);
      return undefined;
    };
    return context;
  };

  const serviceForContext = (context: any) => {
    const service = new ReactoryWorkflowService({ scheduleStore: store, now: clock.now }, context);
    (service as any).workflowRunner = runner;
    return service;
  };

  return {
    clientA,
    clientB,
    users,
    registry,
    runner,
    files,
    store,
    scheduler,
    clock,
    audit,
    contextFor,
    serviceFor: (user, client = clientA) => serviceForContext(contextFor(user, client)),
    setSecret: async (user, client, name, value) => {
      await keychainFor(user._id, client._id).set(name, value);
    },
    secretValue: (prefix) => `${prefix}-${crypto.randomBytes(12).toString('hex')}`,
    auditEvents: (action) => audit.logAuditEvent.mock.calls
      .map(([event]: any[]) => event)
      .filter((event: any) => !action || event.action === action),
    stop: async () => {
      await scheduler.stop();
      resetWorkflowIdentityLoaders();
      resetScheduleOwnerLookups();
      setOwnerSecretNameLookup(null);
      setUserWorkflowsSwitchLookup(null);
    },
  };
}
