/**
 * WP-34 end to end: a workflow administrator promotes a user-owned workflow
 * to the trusted tier, and it runs on a real engine host.
 *
 * Real: the runner, initialised as the server does it, on a workflow-es host
 * with in-memory persistence; its loader over the definition store (in-memory
 * model); the workflow service and the access service, called as GraphQL
 * calls them; the schedule store and the scheduler with its firing checks.
 * The tests run in order, each on what the last left.
 *
 * The privileged step is `custom`, which only copies its resolved config to
 * its outputs, so whether it ran is visible and it does nothing else.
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

jest.mock('node-cron', () => require('../../Scheduler/__tests__/support/fakes').fakeCron);
jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));
jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { BadRequestError } from '@reactory/server-core/exceptions';
import { WorkflowRunner } from '../WorkflowRunner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { setOwnerSecretNameLookup } from '../../../services/Workflow/ownedSchedules';
import { setWorkflowSharingLookups } from '../../../services/Workflow/userDefinitionSharing';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import { clearWorkflowContextCache } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { RUN_AUTHORITY_KEY } from '../../YamlFlow/execution/RunAuthority';
import { createInMemoryWorkflowDefinitionModel } from '../../definitions/__tests__/support/inMemoryWorkflowDefinitionModel';
import { workflowBuildTier } from '../../definitions/userWorkflowEntry';
import { WorkflowScheduler } from '../../Scheduler/Scheduler';
import { MongoScheduleStore } from '../../Scheduler/MongoScheduleStore';
import { resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../../Scheduler/scheduleOwner';
import { createClock, FakeFileScheduleStore } from '../../Scheduler/__tests__/support/fakes';
import { createInMemorySchedulerLockModel, createInMemoryWorkflowScheduleModel } from '../../Scheduler/__tests__/support/inMemoryScheduleModels';
import { setUserWorkflowsSwitchLookup } from '../../definitions/userWorkflowsSwitch';
import { InMemoryStepApprovalStore } from '../../approvals/__tests__/support/InMemoryStepApprovalStore';
import { STEP_APPROVAL_EVENT } from '../../approvals/types';

// User-owned workflows are on in every client of this suite (WP-62); the
// switch has its own tests in definitions/__tests__/userWorkflowsSwitch.test.ts.
beforeAll(() => setUserWorkflowsSwitchLookup(async () => true));
afterAll(() => setUserWorkflowsSwitchLookup(null));

jest.setTimeout(60000);

const RUNNABLE = 0;
const COMPLETE = 2;
const TERMINATED = 3;

const CLIENT = {
  _id: 'ca3400000000000000000000',
  key: 'tenant-p',
  applicationRoles: ['USER', 'ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_AUTHOR'],
  getSetting: (_name: string, defaultValue: any) => ({ data: defaultValue }),
};
const ORG = 'b34000000000000000000001';
const TEAM = 'b34000000000000000000002';
const membership = (roles: string[]) => ({
  clientId: CLIENT._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const user = (id: string, name: string, roles: string[]) => ({ _id: id, email: `${name}@example.test`, deleted: false, memberships: [membership(roles)] });
const OWNER = user('a34000000000000000000011', 'owner', ['USER', 'WORKFLOW_AUTHOR']);
const MEMBER = user('a34000000000000000000012', 'member', ['USER']);
const ADMIN = user('a34000000000000000000013', 'admin', ['USER', 'WORKFLOW_ADMIN']);
const USERS = [OWNER, MEMBER, ADMIN];
const TEAM_MEMBERS = [OWNER._id, MEMBER._id];
const teamIdsOf = async (userId: string) => (TEAM_MEMBERS.includes(userId) ? [TEAM] : []);

const NAMESPACE = `user-${OWNER._id}`;
const id = (name: string, version = '1.0.0') => `${NAMESPACE}.${name}@${version}`;
const SERVER_VALUE_NAME = 'WP34_ENGINE_SERVER_VALUE';

const PROBE_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: mark
    type: set_variable
    config:
      action: set
      key: marked
      value: yes
  - id: probe
    type: custom
    config:
      ran: probe
      server: "\${env.${SERVER_VALUE_NAME}}"
`;

const INVOKER_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: call
    type: service_invoke
    continueOnError: true
    config:
      service: test.EchoService@1.0.0
      method: echo
      params:
        said: hello
`;

/** A privileged step with a retry policy and continueOnError, then a safe one. */
const GUARDED_YAML = `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: probe
    type: custom
    continueOnError: true
    retryPolicy:
      maxAttempts: 3
      backoffStrategy: fixed
      initialDelay: 1500
    config:
      ran: probe
  - id: after
    type: set_variable
    config:
      action: set
      key: after
      value: ran
`;

/** The administrator's own workflow, which starts the owner's promoted Probe. */
const CALLER_YAML = (target: string) => `nameSpace: ignored
name: ignored
version: 1.0.0
steps:
  - id: call
    type: invoke_workflow
    config:
      workflowId: ${target}
`;

/** A service only an unrestricted run may call: no allowlist entry, no `sharedRuns`. */
const echoCalls: any[] = [];
const ECHO_SERVICE = { echo: async (params: any) => { echoCalls.push(params); return { echoed: params }; } };

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe('a promoted user-owned workflow on a real engine host', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wp34-engine-'));
  const previousEnv = {
    APP_DATA_ROOT: process.env.APP_DATA_ROOT,
    REACTORY_DATA: process.env.REACTORY_DATA,
    [SERVER_VALUE_NAME]: process.env[SERVER_VALUE_NAME],
  };
  const definitionModel = createInMemoryWorkflowDefinitionModel() as any;
  const scheduleModel = createInMemoryWorkflowScheduleModel();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 30, 9, 0, 0) + 1000 * tick++);
  const persistence = new MemoryPersistenceProvider();
  let runner: WorkflowRunner;
  let scheduler: WorkflowScheduler;
  /** A second server over the same definition store, with its own engine host. */
  const persistenceB = new MemoryPersistenceProvider();
  let runnerB: WorkflowRunner | null = null;
  const clock = createClock(new Date('2026-12-31T09:00:10.000Z'));
  const fire = async (scheduleId: string) => {
    clock.advance(7 * 24 * 60 * 60 * 1000);
    await scheduler.getSchedule(scheduleId)?.task.fire();
  };

  const contextWith = (base: any): any => {
    const context: any = { log: jest.fn(), colors: { green: (t: string) => t }, ...base };
    context.getService = (serviceId: string) => {
      if (serviceId === WORKFLOW_ACCESS_SERVICE_ID) {
        return new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: teamIdsOf, findBusinessUnits: async () => [] }, context);
      }
      if (serviceId === 'test.EchoService@1.0.0') return ECHO_SERVICE;
      // invoke_workflow starts its child through the workflow service, as the run's user.
      if (serviceId === 'core.ReactoryWorkflowService@1.0.0') return serviceIn(context);
      return undefined;
    };
    return context;
  };
  const serviceIn = (context: any): ReactoryWorkflowService => {
    const service = new ReactoryWorkflowService({ scheduleStore: new MongoScheduleStore({ model: scheduleModel }) }, context);
    (service as any).workflowRunner = runner;
    return service;
  };
  const serviceFor = (caller: any): ReactoryWorkflowService => serviceIn(contextWith({ user: caller, partner: CLIENT }));
  const owner = () => serviceFor(OWNER);
  const member = () => serviceFor(MEMBER);
  const admin = () => serviceFor(ADMIN);

  /**
   * Step approval (WP-37): a privileged step of a promoted version in a run
   * that is not its owner's waits for an approval; these tests check that it
   * does not run. The approval flow itself is in
   * WorkflowRunner.stepApproval.engine.test.ts.
   */
  const approvalStore = new InMemoryStepApprovalStore();
  const approvalOptions = () => ({
    store: approvalStore,
    sweepIntervalMs: 0,
    createTask: async (): Promise<string | null> => null,
    closeTask: async (): Promise<void> => undefined,
    notify: async (): Promise<void> => undefined,
    listClientAdministrators: async (): Promise<string[]> => [],
  });
  /** The run waits, its privileged step `stepId` has not run, and an approval is asked for it. */
  const waitsForApproval = async (instanceId: string, stepId = 'probe'): Promise<WorkflowInstance> => {
    let instance: WorkflowInstance | undefined;
    await waitFor(async () => {
      instance = await persistence.getWorkflowInstance(instanceId);
      const request = approvalStore.all().find((candidate) => candidate.instanceId === instanceId && candidate.step.id === stepId && candidate.status === 'pending');
      return !!instance && !!request && (instance.executionPointers || []).some((pointer: any) =>
        pointer.eventName === STEP_APPROVAL_EVENT && pointer.eventKey === request.id && !pointer.eventPublished);
    }, 20000, `instance ${instanceId} to wait for approval of ${stepId}`);
    expect(instance!.status).toBe(RUNNABLE);
    expect(resultsOf(instance!)[stepId]).toBeUndefined();
    return instance!;
  };
  const finished = async (instanceId: string): Promise<WorkflowInstance> => {
    let instance: WorkflowInstance | undefined;
    await waitFor(async () => {
      instance = await persistence.getWorkflowInstance(instanceId);
      return !!instance && [COMPLETE, TERMINATED].includes(instance.status);
    }, 20000, `instance ${instanceId} to finish`);
    return instance!;
  };
  const errorsOf = (instance: WorkflowInstance) => ((instance.data as any).__errors || []) as Array<{ stepId: string; message: string }>;
  const resultsOf = (instance: WorkflowInstance) => (instance.data as any).stepResults || {};
  const promote = async (name: string): Promise<any> => {
    const { contentHash } = await admin().getUserWorkflow(NAMESPACE, name);
    return admin().promoteUserWorkflow(NAMESPACE, name, contentHash as string, `reviewed ${name}`);
  };

  beforeAll(async () => {
    process.env.APP_DATA_ROOT = dataRoot;
    process.env[SERVER_VALUE_NAME] = 'server-only-value';
    delete process.env.REACTORY_DATA;
    mockContextFactory.mockImplementation(async () => contextWith({ id: 'rebuilt-context' }));
    setWorkflowIdentityLoaders({
      findUserById: async (userId: string) => (USERS.find((u) => u._id === userId) as any) || null,
      findUserByEmail: async (email: string) => (USERS.find((u) => u.email === email) as any) || null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    setScheduleOwnerLookups({ findTeamIds: teamIdsOf, findBusinessUnits: async () => [] });
    setOwnerSecretNameLookup(async () => []);
    setWorkflowSharingLookups({
      findOrganizations: async (ids) => ids.filter((orgId) => orgId === ORG).map((orgId) => ({ id: orgId, activeClients: [CLIENT.key] })),
      findTeams: async (ids) => ids.filter((teamId) => teamId === TEAM).map((teamId) => ({ id: teamId, organizationId: ORG })),
    });
    clearWorkflowContextCache();

    runner = new WorkflowRunner(
      { workflows: [], userDefinitions: { model: definitionModel, now, syncIntervalMs: 0, catalogRoot: null }, stepApprovals: approvalOptions() },
      { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() } as any,
    );
    (runner as any).getPersistenceProvider = async () => persistence;
    await runner.initialize();

    await runner.getScheduler()?.stop();
    scheduler = new WorkflowScheduler(runner, {
      fileStore: new FakeFileScheduleStore(),
      databaseStore: new MongoScheduleStore({ model: scheduleModel, now: clock.now }),
      lockModel: createInMemorySchedulerLockModel(),
      onScheduleDisabled: jest.fn(async () => undefined),
      syncIntervalMs: 0,
      now: clock.now,
      podId: 'pod-1',
    });
    (runner as any).scheduler = scheduler;
    await scheduler.initialize();
  });

  afterAll(async () => {
    await scheduler?.stop();
    await runner?.stop?.();
    await runnerB?.getScheduler()?.stop();
    await runnerB?.stop?.();
    resetWorkflowIdentityLoaders();
    resetScheduleOwnerLookups();
    setOwnerSecretNameLookup(null);
    setWorkflowSharingLookups(null);
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    (fs as any).rmSync(dataRoot, { recursive: true, force: true });
  });

  it('refuses the owner\'s publish of a privileged step', async () => {
    await owner().createUserWorkflow({ name: 'Probe', yaml: PROBE_YAML });
    const published = await owner().publishUserWorkflow(NAMESPACE, 'Probe');
    expect(published.published).toBe(false);
    expect(published.problems).toEqual([expect.objectContaining({ code: 'STEP_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW', stepId: 'probe' })]);
    expect(runner.getWorkflowWithId(id('Probe'))).toBeFalsy();
  });

  it('runs the privileged step of the version a workflow administrator promoted, for its owner', async () => {
    const promoted = await promote('Probe');
    expect(promoted).toMatchObject({ promoted: true, version: '1.0.0', registered: true, trustTier: 'TRUSTED' });
    expect(workflowBuildTier(runner.getWorkflowWithId(id('Probe')) as any)).toBe('trusted');

    const run = await finished((await owner().startWorkflow(id('Probe'), { input: {} } as any)).id);
    expect(run.status).toBe(COMPLETE);
    expect(resultsOf(run).probe).toMatchObject({ success: true, outputs: { ran: 'probe', server: 'server-only-value' } });
    expect((run.data as any)[RUN_AUTHORITY_KEY]).toMatchObject({ shared: false });
  });

  it('refuses at run time a version that is not promoted, even when its entry says trusted', async () => {
    const promotedEntry: any = runner.getWorkflowWithId(id('Probe'));
    const props = { ...promotedEntry.props, name: 'Unpromoted' };
    runner.registerWorkflow({
      ...promotedEntry,
      name: 'Unpromoted',
      props,
      trustTier: 'trusted',
      promotion: { ...promotedEntry.promotion, name: 'Unpromoted' },
      definitionId: undefined,
    });
    expect(workflowBuildTier(runner.getWorkflowWithId(id('Unpromoted')) as any)).toBe('restricted');

    const run = await finished((await owner().startWorkflow(id('Unpromoted'), { input: {} } as any)).id);
    expect(run.status).toBe(TERMINATED);
    expect(resultsOf(run).probe).toBeUndefined();
    expect(errorsOf(run)).toEqual([{ stepId: 'probe', message: expect.stringMatching(/privileged and cannot run in a restricted workflow/) }]);
  });

  it('in a run by someone it is shared with, does not run the privileged step on their authority: it waits for an approval (D10, D12)', async () => {
    await owner().setUserWorkflowAccess(NAMESPACE, 'Probe', { visibility: 'SHARED', teams: [TEAM] });
    const run = await waitsForApproval((await member().startWorkflow(id('Probe'), { input: {} } as any)).id);

    expect((run.data as any)[RUN_AUTHORITY_KEY]).toMatchObject({ shared: true, owners: [{ userId: OWNER._id, clientKey: CLIENT.key }] });
    expect(resultsOf(run).mark).toMatchObject({ success: true });
    expect(errorsOf(run)).toEqual([]);
    // The sharing change did not reset the promotion.
    expect(workflowBuildTier(runner.getWorkflowWithId(id('Probe')) as any)).toBe('trusted');
  });

  it('does not run the privileged step when a workflow administrator, not the owner, starts it: it waits for an approval', async () => {
    const run = await waitsForApproval((await admin().startWorkflow(id('Probe'), { input: {} } as any)).id);
    expect((run.data as any)[RUN_AUTHORITY_KEY]).toMatchObject({ shared: true });
    expect((run.data as any).__reactory?.termination).toBeUndefined();
  });

  it('waits for an approval of the privileged step in a child run that another person\'s workflow started', async () => {
    const adminNs = `user-${ADMIN._id}`;
    await admin().createUserWorkflow({ name: 'Caller', yaml: CALLER_YAML(id('Probe')) });
    expect(await admin().publishUserWorkflow(adminNs, 'Caller')).toMatchObject({ published: true, registered: true });

    const parent = await finished((await admin().startWorkflow(`${adminNs}.Caller@1.0.0`, { input: {} } as any)).id);
    expect(parent.status).toBe(COMPLETE);
    const childId = resultsOf(parent).call?.outputs?.instanceId;
    expect(childId).toBeTruthy();
    const child = await waitsForApproval(childId);
    expect((child.data as any).__identity).toMatchObject({ userId: ADMIN._id });
  });

  it('neither runs, retries nor skips (continueOnError) the privileged step in a shared run: it waits', async () => {
    await owner().createUserWorkflow({ name: 'Guarded', yaml: GUARDED_YAML });
    expect(await promote('Guarded')).toMatchObject({ promoted: true, trustTier: 'TRUSTED' });
    await owner().setUserWorkflowAccess(NAMESPACE, 'Guarded', { visibility: 'SHARED', teams: [TEAM] });

    const own = await finished((await owner().startWorkflow(id('Guarded'), { input: {} } as any)).id);
    expect(own.status).toBe(COMPLETE);
    expect(resultsOf(own).probe).toMatchObject({ success: true });
    expect(resultsOf(own).after).toMatchObject({ success: true });

    const sharedId = (await member().startWorkflow(id('Guarded'), { input: {} } as any)).id;
    await waitsForApproval(sharedId);
    // A retry would come back after 1.5 s; continueOnError would run `after`.
    await new Promise((resolve) => setTimeout(resolve, 1800));
    const shared = await persistence.getWorkflowInstance(sharedId);
    expect(shared.status).toBe(RUNNABLE);
    expect(errorsOf(shared)).toEqual([]);
    expect(resultsOf(shared).probe).toBeUndefined();
    expect(resultsOf(shared).after).toBeUndefined();
    const pointers = ((shared as any).executionPointers || []).filter((pointer: any) => pointer.stepName === 'probe');
    expect(pointers).toHaveLength(1);
  });

  it('keeps the shared-run rules that do not depend on the tier: service_invoke as the starter is refused', async () => {
    await owner().createUserWorkflow({ name: 'Invoker', yaml: INVOKER_YAML });
    expect(await promote('Invoker')).toMatchObject({ promoted: true, trustTier: 'TRUSTED' });
    await owner().setUserWorkflowAccess(NAMESPACE, 'Invoker', { visibility: 'SHARED', teams: [TEAM] });

    const own = await finished((await owner().startWorkflow(id('Invoker'), { input: {} } as any)).id);
    expect(resultsOf(own).call).toMatchObject({ success: true });
    expect(echoCalls).toEqual([{ said: 'hello' }]);

    const shared = await finished((await member().startWorkflow(id('Invoker'), { input: {} } as any)).id);
    expect(resultsOf(shared).call).toMatchObject({ success: false });
    expect(resultsOf(shared).call.metadata).toMatchObject({ code: 'SERVICE_METHOD_NOT_ALLOWED_IN_SHARED_RUN' });
    expect(echoCalls).toHaveLength(1);
  });

  it('runs trusted on the owner\'s own schedule, and waits for an approval on a schedule of someone it is shared with', async () => {
    const own = await owner().createWorkflowSchedule({
      name: 'Owner weekly', workflow: { id: id('Probe') }, schedule: { cron: '0 9 * * 1' },
    } as any);
    const theirs = await member().createWorkflowSchedule({
      name: 'Member weekly', workflow: { id: id('Probe') }, schedule: { cron: '0 9 * * 1' },
    } as any);
    await fire(own.id);
    await fire(theirs.id);
    const stored = (scheduleId: string) => scheduleModel.all().find((doc: any) => String(doc._id) === scheduleId.replace('db:', ''));

    const ownRun = await finished(stored(own.id).lastInstanceId);
    expect(ownRun.status).toBe(COMPLETE);
    expect(resultsOf(ownRun).probe).toMatchObject({ success: true });

    await waitsForApproval(stored(theirs.id).lastInstanceId);
  });

  it('a second server picks up the promoted version, with its tier, and runs it trusted for the owner', async () => {
    runnerB = new WorkflowRunner(
      { workflows: [], userDefinitions: { model: definitionModel, now, syncIntervalMs: 0, catalogRoot: null }, stepApprovals: approvalOptions() },
      { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() } as any,
    );
    (runnerB as any).getPersistenceProvider = async () => persistenceB;
    await runnerB.initialize();
    await runnerB.getScheduler()?.stop();

    expect(workflowBuildTier(runnerB.getWorkflowWithId(id('Probe')) as any)).toBe('trusted');
    const onB = serviceFor(OWNER);
    (onB as any).workflowRunner = runnerB;
    const started = await onB.startWorkflow(id('Probe'), { input: {} } as any);
    let run: WorkflowInstance | undefined;
    await waitFor(async () => {
      run = await persistenceB.getWorkflowInstance(started.id);
      return !!run && [COMPLETE, TERMINATED].includes(run.status);
    }, 20000, 'the run on the second server');
    expect(run!.status).toBe(COMPLETE);
    expect(resultsOf(run!).probe).toMatchObject({ success: true, outputs: { ran: 'probe' } });
  });

  it('withdrawn, the version can no longer be started, and its owner cannot enable it again', async () => {
    const view = await admin().withdrawUserWorkflowPromotion(NAMESPACE, 'Probe', '1.0.0', 'The probe is no longer needed');
    expect(view.versions[0]).toMatchObject({ version: '1.0.0', status: 'DISABLED', trustTier: 'RESTRICTED' });

    await expect(owner().startWorkflow(id('Probe'), { input: {} } as any)).rejects.toThrow(/not registered/);
    await expect(owner().enableUserWorkflow(NAMESPACE, 'Probe', '1.0.0')).rejects.toBeInstanceOf(BadRequestError);
    await owner().enableUserWorkflow(NAMESPACE, 'Probe');
    await expect(owner().startWorkflow(id('Probe'), { input: {} } as any)).rejects.toThrow(/not registered/);

    // The second server learns of it on its next pass.
    await runnerB!.getUserDefinitions()!.sync({ full: true });
    const onB = serviceFor(OWNER);
    (onB as any).workflowRunner = runnerB;
    await expect(onB.startWorkflow(id('Probe'), { input: {} } as any)).rejects.toThrow(/not registered/);
  });
});
