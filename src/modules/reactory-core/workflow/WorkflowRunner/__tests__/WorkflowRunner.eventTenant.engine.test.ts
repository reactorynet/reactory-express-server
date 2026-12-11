/**
 * Waiting runs still resume after the engine tenant moved to the identity's client.
 *
 * The engine matches event subscriptions by tenant, so a run waiting on an event
 * resumes only when the event is published under the run's tenant. Runs now take
 * their tenant from the client in their stamped identity. These tests start YAML
 * workflows through the real runner onto a real workflow-es host, and publish
 * every way the server does, through ReactoryWorkflowService:
 *
 * - `wait_event`, published by `publishWorkflowEvent` with no tenant (the
 *   caller's client, which is the run's client when the caller started it);
 * - `wait_event`, signalled by an operator with `signalWorkflowInstance` (the
 *   run's own tenant);
 * - `user_activity`, completed by the task's user, who did not start the run and
 *   acts in another client than the run's (a schedule's run): the tenant comes
 *   from the task's run (`taskEventTenant.ts`), as TaskResolver's completion
 *   path publishes it.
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

/** Tasks the user_activity step creates. */
const mockTasks: any[] = [];
jest.mock('@reactory/server-modules/reactory-core/models/Task', () => {
  class TaskModel {
    _id: any;
    constructor(doc: Record<string, any>) {
      Object.assign(this, doc);
      const id = `task-${mockTasks.length + 1}`;
      this._id = { toString: () => id };
    }
    async save() { mockTasks.push(this); return this; }
    static findOne() { return { exec: async (): Promise<null> => null }; }
  }
  return { __esModule: true, default: TaskModel };
});

jest.mock('../../../../../amq', () => ({ onWorkflowEvent: jest.fn(), raiseWorkFlowEvent: jest.fn() }));
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('@reactorynet/workflow-es-mongodb', () => ({
  MongoDBPersistence: jest.fn(() => ({ connect: jest.fn(), close: jest.fn() })),
}));

import { configureWorkflow, MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { WorkflowRunner, IWorkflow } from '../WorkflowRunner';
import ReactoryWorkflowService from '../../../services/Workflow/ReactoryWorkflowService';
import { setTaskEventLoader } from '../../../services/Workflow/taskEventTenant';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../access/WorkflowAccessService';
import { YamlStepRegistry } from '../../YamlFlow/steps/registry/YamlStepRegistry';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../YamlFlow/execution/YamlFlowRuntime';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { TASK_COMPLETED_EVENT } from '../../YamlFlow/steps/core/UserActivityStep';

jest.setTimeout(45000);

const COMPLETE = 2;
const TERMINATED = 3;

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'tenant-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'tenant-b' };
const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});
const ALICE = { _id: 'a00000000000000000000001', email: 'alice@example.test', deleted: false, memberships: [membership(CLIENT_A, ['USER'])] };
const BOB = { _id: 'a00000000000000000000002', email: 'bob@example.test', deleted: false, memberships: [membership(CLIENT_A, ['USER'])] };
const OPERATOR = { _id: 'a00000000000000000000003', email: 'op@example.test', deleted: false, memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_OPERATOR'])] };
const SCHEDULE_USER = { _id: 'a00000000000000000000004', email: 'sched@example.test', deleted: false, memberships: [membership(CLIENT_B, ['USER'])] };
const USERS = [ALICE, BOB, OPERATOR, SCHEDULE_USER];

const SYSTEM_CONTEXT: any = { modules: [], user: null, partner: { key: 'system-client' }, log: jest.fn() };

const waiter: IWorkflow = {
  nameSpace: 'test', name: 'Waiter', version: '1.0.0', category: 'workflow', workflowType: 'YAML', component: null,
  props: {
    nameSpace: 'test', name: 'Waiter', version: '1.0.0',
    steps: [
      { id: 'awaitApproval', type: 'wait_event', config: { eventName: 'approval', eventKey: 'input.requestId', outputVariable: 'approval' } },
      { id: 'after', type: 'set_variable', dependsOn: 'awaitApproval', config: { action: 'set', key: 'resumed', value: true } },
    ],
  },
} as any;

const approval: IWorkflow = {
  nameSpace: 'test', name: 'Approval', version: '1.0.0', category: 'workflow', workflowType: 'YAML', component: null,
  props: {
    nameSpace: 'test', name: 'Approval', version: '1.0.0',
    steps: [
      { id: 'approve', type: 'user_activity', config: { activityType: 'approval', assignee: BOB._id, message: 'Approve?' } },
      { id: 'after', type: 'set_variable', dependsOn: 'approve', config: { action: 'set', key: 'resumed', value: true } },
    ],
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

describe('waiting runs resume under the identity\'s tenant', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;
  let runner: WorkflowRunner;

  const serviceFor = (user: any, partner: any): ReactoryWorkflowService => {
    const context: any = { user, partner, log: jest.fn(), hasRole: () => true, colors: { green: (t: string) => t } };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] }, context)
      : undefined);
    const service = new ReactoryWorkflowService({}, context);
    (service as any).workflowRunner = runner;
    return service;
  };

  const waitingOn = (id: string, eventName: string) => waitFor(async () => {
    const instance = await persistence.getWorkflowInstance(id);
    return !!(instance?.executionPointers || []).some((p: any) => p.eventName === eventName && !p.eventPublished);
  }, 15000, `instance ${id} to wait on '${eventName}'`);

  const finished = async (id: string): Promise<WorkflowInstance> => {
    let instance: WorkflowInstance | undefined;
    await waitFor(async () => {
      instance = await persistence.getWorkflowInstance(id);
      return !!instance && [COMPLETE, TERMINATED].includes(instance.status);
    }, 20000, `instance ${id} to finish`);
    return instance!;
  };

  beforeEach(async () => {
    mockTasks.length = 0;
    mockContextFactory.mockReset().mockImplementation(async () => ({ id: 'rebuilt-context', log: jest.fn() }));
    setWorkflowIdentityLoaders({
      findUserById: async (id: string) => (USERS.find((u) => u._id === id) as any) || null,
      findUserByEmail: async (email: string) => (USERS.find((u) => u.email === email) as any) || null,
      findClientByKey: async (key: string) => ([CLIENT_A, CLIENT_B].find((c) => c.key === key) as any) || null,
    });
    clearWorkflowContextCache();
    setTaskEventLoader(async (taskId: string) => {
      const task = mockTasks.find((t) => t._id.toString() === taskId);
      return task ? { user: task.user, instanceId: task.instanceId } : null;
    });

    persistence = new MemoryPersistenceProvider();
    const config = configureWorkflow();
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    await host.start();

    runner = new WorkflowRunner({ workflows: [waiter, approval] }, SYSTEM_CONTEXT);
    (runner as any).state.host = host;
    (runner as any)._isInitialized = true;
    runner.getLifecycleManager().setPersistence(persistence as any);
    configureYamlFlowRuntime({ registry: new YamlStepRegistry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    await host?.stop();
    await runner?.getLifecycleManager().stop();
    setTaskEventLoader(null);
    resetWorkflowIdentityLoaders();
  });

  it('wait_event: the starter publishes with no tenant, and the run resumes', async () => {
    const alice = serviceFor(ALICE, CLIENT_A);
    const started = await alice.startWorkflow('test.Waiter@1.0.0', { input: { requestId: 'req-1' } } as any);
    const id = started.id;
    await waitingOn(id, 'approval');

    const armed = await persistence.getWorkflowInstance(id);
    expect(armed.tenantId).toBe('tenant-a');
    expect((armed.data as any).__identity).toEqual({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' });
    expect((armed.data as any).__origin).toEqual({ kind: 'manual' });

    expect((await alice.publishWorkflowEvent('approval', 'req-1', { approved: true })).success).toBe(true);
    const done = await finished(id);
    expect(done.status).toBe(COMPLETE);
    expect((done.data as any).variables.resumed).toBe(true);
  });

  it('wait_event: an operator of the client signals the run, under its own tenant', async () => {
    const started = await serviceFor(ALICE, CLIENT_A).startWorkflow('test.Waiter@1.0.0', { input: { requestId: 'req-2' } } as any);
    await waitingOn(started.id, 'approval');

    const result = await serviceFor(OPERATOR, CLIENT_A).signalWorkflowInstance(started.id, { approved: true });
    expect(result.success).toBe(true);
    expect((await finished(started.id)).status).toBe(COMPLETE);
  });

  it('user_activity: the task\'s user completes it from another client, and a scheduled run resumes', async () => {
    // A schedule's run: no request context, the schedule's user and client.
    const id = await runner.startWorkflow(
      'test.Approval@1.0.0',
      '1.0.0',
      { scheduleId: 'nightly', scheduledAt: '2026-12-01T00:00:00Z' },
      undefined,
      { userId: SCHEDULE_USER._id, partnerKey: 'tenant-b' },
    );
    await waitingOn(id, TASK_COMPLETED_EVENT);

    const armed = await persistence.getWorkflowInstance(id);
    // The schedule's client, not the runner's (system) client.
    expect(armed.tenantId).toBe('tenant-b');
    expect((armed.data as any).__origin).toEqual({ kind: 'schedule', scheduleId: 'nightly' });
    expect(mockTasks).toHaveLength(1);
    const taskId = mockTasks[0]._id.toString();
    expect(String(mockTasks[0].user)).toBe(BOB._id);

    // Bob acts in client A. He may not read the run, so TaskResolver learns no
    // tenant from it and publishes without one, as it does in production.
    const bob = serviceFor(BOB, CLIENT_A);
    expect(await bob.getWorkflowHistoryById(id)).toBeNull();
    const result = await bob.publishWorkflowEvent(TASK_COMPLETED_EVENT, taskId, { approved: true, completedBy: BOB._id });
    expect(result.success).toBe(true);
    expect(result.data.tenantId).toBe('tenant-b');

    const done = await finished(id);
    expect(done.status).toBe(COMPLETE);
    expect((done.data as any).variables.resumed).toBe(true);
  });

  it('user_activity: someone other than the task\'s user cannot wake a run of another client', async () => {
    const id = await runner.startWorkflow(
      'test.Approval@1.0.0', '1.0.0', {}, undefined, { userId: SCHEDULE_USER._id, partnerKey: 'tenant-b' },
    );
    await waitingOn(id, TASK_COMPLETED_EVENT);
    const taskId = mockTasks[0]._id.toString();

    // Alice is not the task's user: the event goes to her own client, where nothing waits.
    expect((await serviceFor(ALICE, CLIENT_A).publishWorkflowEvent(TASK_COMPLETED_EVENT, taskId, { approved: true })).data.tenantId)
      .toBe('tenant-a');
    // And she cannot name the run's client explicitly.
    expect((await serviceFor(ALICE, CLIENT_A).publishWorkflowEvent(TASK_COMPLETED_EVENT, taskId, {}, 'tenant-b')).success).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 1500));
    const still = await persistence.getWorkflowInstance(id);
    expect(still.status).not.toBe(COMPLETE);
  });
});
