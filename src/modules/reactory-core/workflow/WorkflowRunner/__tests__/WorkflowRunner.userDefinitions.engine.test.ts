/**
 * WP-31: user-owned definitions on a real engine host.
 *
 * Two runners, each initialised the way the server does it (`initialize()`)
 * on its own workflow-es host, share one definition store (the in-memory
 * model). Everything a user can do goes through ReactoryWorkflowService and
 * core.WorkflowAccessService, as GraphQL does. The tests run in order: later
 * ones publish, disable and delete versions the earlier ones used.
 *
 * - A published user-owned definition is registered at start, before the
 *   worker starts, built restricted, and runs for its owner.
 * - A privileged step or a refused expression keeps a definition from being
 *   registered, and the reason is recorded.
 * - Another user cannot see or start it; a user it is shared with can; a
 *   workflow admin of its client can; an admin of another client cannot.
 * - It cannot be started with no user, in another client, or through the
 *   in-process start event.
 * - A version published on one runner appears on the other after a sync pass.
 * - A disabled or deleted version can no longer be started on either.
 */
const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) { registry.set(id, manager); }
    static forInstance(id: string) { return registry.get(id) || null; }
    static unregister(id: string) { registry.delete(id); }
    debug() { /* quiet */ }
    info() { /* quiet */ }
    warn() { /* quiet */ }
    error() { /* quiet */ }
    async close() { registry.delete(this.instanceId); }
  }
  return { __esModule: true, InstanceResourceManager };
});

const mockAmqHandlers: Array<{ name: string; handler: (payload: any) => Promise<void> }> = [];
jest.mock('../../../../../amq', () => ({
  onWorkflowEvent: jest.fn((name: string, handler: any) => { mockAmqHandlers.push({ name, handler }); }),
  raiseWorkFlowEvent: jest.fn(),
}));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ log: jest.fn(), record: jest.fn() })),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryPersistenceProvider, WorkflowHost, WorkflowInstance } from '@reactorynet/workflow-es';
import logger from '../../../../../logging';
import { WorkflowRunner, IWorkflow } from '../WorkflowRunner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import * as YamlFlowBuilder from '../../YamlFlow/YamlFlowBuilder';
import { clearWorkflowContextCache } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { STEP_NOT_ALLOWED_CODE } from '../../YamlFlow/validators/StepTrustValidator';
import { EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE } from '../../YamlFlow/validators/ExpressionSafetyValidator';
import { UserWorkflowDefinitions } from '../../definitions/UserWorkflowDefinitions';
import { UserWorkflowStartError } from '../../definitions/userWorkflowStart';
import { WorkflowDefinitionStore } from '../../definitions/WorkflowDefinitionStore';
import { createInMemoryWorkflowDefinitionModel } from '../../definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { privilegedYaml, refusedExpressionYaml } from '../../definitions/__tests__/support/runnerScenarios';
import { setUserWorkflowsSwitchLookup } from '../../definitions/userWorkflowsSwitch';

// User-owned workflows are on in every client of this suite (WP-62); the
// switch has its own tests in definitions/__tests__/userWorkflowsSwitch.test.ts.
beforeAll(() => setUserWorkflowsSwitchLookup(async () => true));
afterAll(() => setUserWorkflowsSwitchLookup(null));

jest.setTimeout(60000);

const COMPLETE = 2;
const TERMINATED = 3;

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'tenant-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'tenant-b' };
const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const user = (id: string, name: string, memberships: any[]) => ({ _id: id, email: `${name}@example.test`, deleted: false, memberships });
const OWNER = user('a00000000000000000000001', 'owner', [membership(CLIENT_A, ['USER'])]);
const COLLEAGUE = user('a00000000000000000000002', 'colleague', [membership(CLIENT_A, ['USER'])]);
const STRANGER = user('a00000000000000000000003', 'stranger', [membership(CLIENT_A, ['USER'])]);
const ADMIN_A = user('a00000000000000000000004', 'admin-a', [membership(CLIENT_A, ['USER', 'WORKFLOW_ADMIN'])]);
const ADMIN_B = user('a00000000000000000000005', 'admin-b', [membership(CLIENT_B, ['USER', 'WORKFLOW_ADMIN', 'ADMIN'])]);
const USERS = [OWNER, COLLEAGUE, STRANGER, ADMIN_A, ADMIN_B];

const NAMESPACE = `user-${OWNER._id}`;
const GREETER_V1 = `${NAMESPACE}.Greeter@1.0.0`;
const GREETER_V2 = `${NAMESPACE}.Greeter@1.0.1`;

const greeterYaml = (greeting: string) => `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: mark
    type: set_variable
    config:
      action: set
      key: greeting
      value: ${greeting}
`;

/** A platform workflow, declared by a module: it must still build trusted. */
const platform: IWorkflow = {
  nameSpace: 'test', name: 'Plain', version: '1.0.0', category: 'workflow', workflowType: 'YAML', component: null,
  props: {
    nameSpace: 'test', name: 'Plain', version: '1.0.0',
    steps: [{ id: 'mark', type: 'set_variable', config: { action: 'set', key: 'done', value: true } }],
  },
} as any;

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe('user-owned definitions on a real engine host', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wp31-engine-'));
  const previousEnv = { APP_DATA_ROOT: process.env.APP_DATA_ROOT, REACTORY_DATA: process.env.REACTORY_DATA };
  const model = createInMemoryWorkflowDefinitionModel() as any;
  let tick = 0;
  /** A clock the test owns, for document times and retirement times. */
  const clock = () => new Date(Date.UTC(2026, 11, 12, 9, 0, 0) + 1000 * tick++);
  const seedStore = new WorkflowDefinitionStore({ model, now: clock });

  const runners: Record<'A' | 'B', { runner: WorkflowRunner; persistence: MemoryPersistenceProvider; busStart: (payload: any) => Promise<void> }> = {} as any;
  const buildCalls: Array<{ id: string; tier: unknown; WorkflowClass: any }> = [];
  const order: string[] = [];

  const systemContext = (): any => ({ modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() });

  const serviceFor = (on: 'A' | 'B', caller: any, client: any): ReactoryWorkflowService => {
    const context: any = { user: caller, partner: client, log: jest.fn(), hasRole: () => true, colors: { green: (t: string) => t } };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] }, context)
      : undefined);
    const service = new ReactoryWorkflowService({}, context);
    (service as any).workflowRunner = runners[on].runner;
    return service;
  };

  const finished = async (on: 'A' | 'B', id: string): Promise<WorkflowInstance> => {
    let instance: WorkflowInstance | undefined;
    await waitFor(async () => {
      instance = await runners[on].persistence.getWorkflowInstance(id);
      return !!instance && [COMPLETE, TERMINATED].includes(instance.status);
    }, 20000, `instance ${id} to finish`);
    return instance!;
  };

  const startRuns = async (on: 'A' | 'B', caller: any, client: any, workflowId: string): Promise<WorkflowInstance> => {
    const started = await serviceFor(on, caller, client).startWorkflow(workflowId, { input: {} } as any);
    return finished(on, started.id);
  };

  const boot = async (name: 'A' | 'B'): Promise<void> => {
    const persistence = new MemoryPersistenceProvider();
    const runner = new WorkflowRunner(
      { workflows: [{ ...platform }], userDefinitions: { model, now: clock, syncIntervalMs: 0, catalogRoot: null } },
      systemContext(),
    );
    (runner as any).getPersistenceProvider = async () => persistence;
    const definitions = runner.getUserDefinitions() as UserWorkflowDefinitions;
    const load = definitions.loadAtStart.bind(definitions);
    jest.spyOn(definitions, 'loadAtStart').mockImplementation(async () => {
      const result = await load();
      order.push(`${name}:loaded`);
      return result;
    });
    const before = mockAmqHandlers.length;
    await runner.initialize();
    const busStart = mockAmqHandlers.slice(before).find((entry) => entry.name === 'startWorkflow')?.handler as any;
    runners[name] = { runner, persistence, busStart };
  };

  beforeAll(async () => {
    process.env.APP_DATA_ROOT = dataRoot;
    delete process.env.REACTORY_DATA;
    mockContextFactory.mockImplementation(async () => ({ id: 'rebuilt-context', log: jest.fn() }));
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (USERS.find((u) => u._id === id) as any) || null,
      findUserByEmail: async (email: string) => (USERS.find((u) => u.email === email) as any) || null,
      findClientByKey: async (key: string) => ([CLIENT_A, CLIENT_B].find((c) => c.key === key) as any) || null,
    });
    clearWorkflowContextCache();

    const build = YamlFlowBuilder.buildYamlWorkflowClass;
    jest.spyOn(YamlFlowBuilder, 'buildYamlWorkflowClass').mockImplementation((def: any, tier?: any) => {
      const WorkflowClass = build(def, tier);
      buildCalls.push({ id: `${def.nameSpace}.${def.name}@${def.version}`, tier, WorkflowClass });
      return WorkflowClass;
    });
    const hostStart = WorkflowHost.prototype.start;
    jest.spyOn(WorkflowHost.prototype, 'start').mockImplementation(async function (this: any) {
      order.push('host:start');
      return hostStart.call(this);
    });

    // Published before either server starts.
    await seedStore.createDraft({ ownerId: OWNER._id, clientId: CLIENT_A._id, clientKey: CLIENT_A.key, name: 'Greeter', yaml: greeterYaml('hello') });
    await seedStore.publish({ ownerId: OWNER._id, name: 'Greeter' });
    await seedStore.setAccess({ ownerId: OWNER._id, name: 'Greeter' }, { visibility: 'shared', users: [COLLEAGUE._id] });
    for (const [name, yaml] of [['Shell', privilegedYaml], ['Sneaky', refusedExpressionYaml]]) {
      await seedStore.createDraft({ ownerId: OWNER._id, clientId: CLIENT_A._id, clientKey: CLIENT_A.key, name, yaml });
      await seedStore.publish({ ownerId: OWNER._id, name });
    }

    await boot('A');
    await boot('B');
  });

  afterAll(async () => {
    for (const { runner } of Object.values(runners)) await runner.stop();
    resetWorkflowIdentityLoaders();
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // `rmSync` is missing from the @types/node this repository pins.
    (fs as any).rmSync(dataRoot, { recursive: true, force: true });
  });

  it('registers a published definition at start, before the worker starts, built restricted', () => {
    expect(order).toEqual(['A:loaded', 'host:start', 'B:loaded', 'host:start']);
    for (const name of ['A', 'B'] as const) {
      const entry = runners[name].runner.getWorkflowByName(NAMESPACE, 'Greeter');
      expect(entry).toMatchObject({ version: '1.0.0', origin: 'user', ownerId: OWNER._id, clientKey: CLIENT_A.key, trustTier: 'restricted' });
    }
    const greeterBuilds = buildCalls.filter((call) => call.id === GREETER_V1);
    expect(greeterBuilds).toHaveLength(2);
    for (const call of greeterBuilds) {
      expect(call.tier).toBe('restricted');
      expect(new call.WorkflowClass().trustTier).toBe('restricted');
    }
    // A platform definition builds exactly as before: the default tier.
    const platformBuilds = buildCalls.filter((call) => call.id === 'test.Plain@1.0.0');
    expect(platformBuilds.length).toBeGreaterThan(0);
    for (const call of platformBuilds) {
      expect(call.tier).toBeUndefined();
      expect(new call.WorkflowClass().trustTier).toBe('trusted');
    }
  });

  it('runs it for its owner, in its client', async () => {
    const done = await startRuns('A', OWNER, CLIENT_A, GREETER_V1);
    expect(done.status).toBe(COMPLETE);
    expect((done.data as any).variables.greeting).toBe('hello');
    expect((done.data as any).__identity).toMatchObject({ userId: OWNER._id, partnerKey: CLIENT_A.key });
    expect(done.tenantId).toBe(CLIENT_A.key);
  });

  it('serves its source from the store', async () => {
    const result = await serviceFor('A', OWNER, CLIENT_A).getWorkflowYamlDefinition(NAMESPACE, 'Greeter', '1.0.0');
    expect(result).toMatchObject({ loadStatus: 'SUCCESS', sourceType: 'USER', nameSpace: NAMESPACE, name: 'Greeter', version: '1.0.0' });
    expect(result.location).toBeUndefined();
    expect(result.yamlSource).toContain('greeting');
    const hidden = await serviceFor('A', STRANGER, CLIENT_A).getWorkflowYamlDefinition(NAMESPACE, 'Greeter', '1.0.0');
    expect(hidden.loadStatus).toBe('NOT_FOUND');
    expect(hidden.yamlSource).toBeUndefined();
  });

  it('does not register a definition with a privileged step or a refused expression', async () => {
    for (const name of ['A', 'B'] as const) {
      const { runner } = runners[name];
      expect(runner.getWorkflowByName(NAMESPACE, 'Shell')).toBeUndefined();
      expect(runner.getWorkflowByName(NAMESPACE, 'Sneaky')).toBeUndefined();
      const definitions = runner.getUserDefinitions() as UserWorkflowDefinitions;
      expect(definitions.getRejection(NAMESPACE, 'Shell', '1.0.0')?.problems.map((p) => p.code)).toEqual([STEP_NOT_ALLOWED_CODE]);
      expect(definitions.getRejection(NAMESPACE, 'Sneaky', '1.0.0')?.problems.map((p) => p.code))
        .toEqual([EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE]);
    }
    expect(buildCalls.some((call) => /\.(Shell|Sneaky)@/.test(call.id))).toBe(false);
    await expect(serviceFor('A', OWNER, CLIENT_A).startWorkflow(`${NAMESPACE}.Shell@1.0.0`, { input: {} } as any))
      .rejects.toThrow(/Workflow not registered/);
  });

  it('is hidden from another user of the client, who cannot start it', async () => {
    const stranger = serviceFor('A', STRANGER, CLIENT_A);
    await expect(stranger.getWorkflowWithId(GREETER_V1)).rejects.toThrow(/not found/);
    await expect(stranger.startWorkflow(GREETER_V1, { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
    const registry = await stranger.getWorkflowRegistry();
    expect(registry.workflows.map((workflow: any) => workflow.nameSpace)).not.toContain(NAMESPACE);
  });

  it('can be seen and started by a user it is shared with, as that user', async () => {
    await expect(serviceFor('A', COLLEAGUE, CLIENT_A).getWorkflowWithId(GREETER_V1)).resolves.toMatchObject({ name: 'Greeter' });
    const done = await startRuns('A', COLLEAGUE, CLIENT_A, GREETER_V1);
    expect(done.status).toBe(COMPLETE);
    expect((done.data as any).__identity.userId).toBe(COLLEAGUE._id);
  });

  it('can be started by a workflow admin of its client, but not by an admin of another client', async () => {
    const done = await startRuns('A', ADMIN_A, CLIENT_A, GREETER_V1);
    expect(done.status).toBe(COMPLETE);

    const otherAdmin = serviceFor('A', ADMIN_B, CLIENT_B);
    await expect(otherAdmin.getWorkflowWithId(GREETER_V1)).rejects.toThrow(/not found/);
    await expect(otherAdmin.startWorkflow(GREETER_V1, { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
  });

  it('cannot be started with no user, in another client, or through the in-process start event', async () => {
    const { runner, busStart } = runners.A;
    await expect(runner.startWorkflow(GREETER_V1, '1.0.0', { input: {} })).rejects.toMatchObject({
      name: 'UserWorkflowStartError', code: 'USER_WORKFLOW_NEEDS_USER',
    });
    await expect(runner.startWorkflow(GREETER_V1, '1.0.0', { input: {} }, undefined, { userId: OWNER._id, partnerKey: CLIENT_B.key }))
      .rejects.toBeInstanceOf(UserWorkflowStartError);
    // A bare name never reaches a user's workflow.
    await expect(runner.startWorkflow('Greeter', '1.0.0', { input: {} }, undefined, { userId: OWNER._id, partnerKey: CLIENT_A.key }))
      .rejects.toThrow(/not registered/i);

    const startSpy = jest.spyOn(runner, 'startWorkflow');
    (logger.warn as jest.Mock).mockClear();
    await busStart({ id: GREETER_V1, version: '1.0.0', data: {}, src: 'test' });
    expect(startSpy).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Refused a bus start of ${GREETER_V1}`));
    startSpy.mockRestore();
  });

  it('registers a version published on one runner on the other after a sync pass', async () => {
    const definitionsA = runners.A.runner.getUserDefinitions() as UserWorkflowDefinitions;
    const definitionsB = runners.B.runner.getUserDefinitions() as UserWorkflowDefinitions;
    const store = definitionsA.getStore();
    await store.saveDraft({ ownerId: OWNER._id, name: 'Greeter' }, { yaml: greeterYaml('hello again') });
    const { definition } = await store.publish({ ownerId: OWNER._id, name: 'Greeter' });
    expect((await definitionsA.registerPublished(definition)).change).toBe('registered');

    expect((await startRuns('A', OWNER, CLIENT_A, GREETER_V2)).status).toBe(COMPLETE);
    await expect(serviceFor('B', OWNER, CLIENT_A).startWorkflow(GREETER_V2, { input: {} } as any))
      .rejects.toThrow(/Workflow not registered/);

    expect((await definitionsB.sync()).registered).toEqual([GREETER_V2]);
    const done = await startRuns('B', OWNER, CLIENT_A, GREETER_V2);
    expect(done.status).toBe(COMPLETE);
    expect((done.data as any).variables.greeting).toBe('hello again');
    expect(buildCalls.filter((call) => call.id === GREETER_V2).map((call) => call.tier)).toEqual(['restricted', 'restricted']);
  });

  it('cannot start a disabled version, then a deleted workflow, on either runner', async () => {
    const definitionsA = runners.A.runner.getUserDefinitions() as UserWorkflowDefinitions;
    const definitionsB = runners.B.runner.getUserDefinitions() as UserWorkflowDefinitions;
    const store = definitionsA.getStore();

    await store.disable({ ownerId: OWNER._id, name: 'Greeter' }, { version: '1.0.1' });
    await definitionsA.refreshWorkflow(NAMESPACE, 'Greeter');
    await definitionsB.sync();
    for (const name of ['A', 'B'] as const) {
      const owner = serviceFor(name, OWNER, CLIENT_A);
      await expect(owner.startWorkflow(GREETER_V2, { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
      await expect(owner.getWorkflowWithId(GREETER_V2)).rejects.toThrow(/not found/);
      await expect(runners[name].runner.startWorkflow(GREETER_V2, '1.0.1', { input: {} }, undefined, { userId: OWNER._id, partnerKey: CLIENT_A.key }))
        .rejects.toThrow(/Workflow not registered/);
      // A lookup by name falls back to the version still published.
      expect(runners[name].runner.getWorkflowByName(NAMESPACE, 'Greeter')?.version).toBe('1.0.0');
      expect((await startRuns(name, OWNER, CLIENT_A, GREETER_V1)).status).toBe(COMPLETE);
    }

    await store.softDelete({ ownerId: OWNER._id, name: 'Greeter' });
    await definitionsA.refreshWorkflow(NAMESPACE, 'Greeter');
    await definitionsB.sync();
    for (const name of ['A', 'B'] as const) {
      const owner = serviceFor(name, OWNER, CLIENT_A);
      await expect(owner.startWorkflow(GREETER_V1, { input: {} } as any)).rejects.toThrow(/Workflow not registered/);
      expect(runners[name].runner.getWorkflowByName(NAMESPACE, 'Greeter')).toBeUndefined();
      expect((await owner.getWorkflowYamlDefinition(NAMESPACE, 'Greeter', '1.0.0')).loadStatus).toBe('NOT_FOUND');
      // The engine keeps the definitions; the registry keeps them marked.
      const retired = runners[name].runner.getRegisteredWorkflows().filter((workflow) => workflow.nameSpace === NAMESPACE);
      expect(retired.map((workflow) => [workflow.version, workflow.retired?.reason]).sort())
        .toEqual([['1.0.0', 'deleted'], ['1.0.1', 'deleted']]);
    }
  });
});
