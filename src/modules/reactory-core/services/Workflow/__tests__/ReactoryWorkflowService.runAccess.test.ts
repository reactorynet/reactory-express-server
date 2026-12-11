/**
 * Who may see and control a workflow run, through ReactoryWorkflowService.
 *
 * A run is for the user who started it and for workflow administrators and
 * operators of its client. The service is driven with a real lifecycle manager
 * over a MongoDB-shaped provider (see LifecycleManager/__tests__/support), so the
 * list queries, the initiator filter and the single-run checks are the real ones.
 *
 * Callers, all in client A unless named otherwise:
 * - Alice and Bob: ordinary users;
 * - Carol: an ordinary user whose run predates stamped user ids (email only);
 * - an operator (WORKFLOW_OPERATOR) of client A;
 * - an administrator (ADMIN, WORKFLOW_ADMIN) of client B.
 */
const mockRunner: any = {};

jest.mock('../../../workflow/WorkflowRunner/WorkflowRunner', () => ({
  WorkflowRunner: { getInstance: jest.fn(() => mockRunner) },
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import ReactoryWorkflowService from '../ReactoryWorkflowService';
import { setTaskEventLoader } from '../taskEventTenant';
import { selectWorkflowByName } from '../workflowAccess';
import { WORKFLOW_ACCESS_SERVICE_ID, WorkflowAccessService } from '../../../workflow/access/WorkflowAccessService';
import { WorkflowLifecycleManager } from '../../../workflow/LifecycleManager/LifecycleManager';
import { TASK_COMPLETED_EVENT } from '../../../workflow/YamlFlow/steps/core/UserActivityStep';
import { fakeMongoInstanceProvider, IFakeInstanceDoc } from '../../../workflow/LifecycleManager/__tests__/support/fakeMongoInstanceProvider';

const CLIENT_A = { _id: 'ca0000000000000000000000', key: 'client-a' };
const CLIENT_B = { _id: 'cb0000000000000000000000', key: 'client-b' };

const membership = (client: { _id: string }, roles: string[]) => ({
  clientId: client._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled: true,
});

const ALICE = { _id: 'a00000000000000000000001', email: 'alice@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const BOB = { _id: 'a00000000000000000000002', email: 'bob@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const CAROL = { _id: 'a00000000000000000000003', email: 'carol@example.test', memberships: [membership(CLIENT_A, ['USER'])] };
const OPERATOR_A = { _id: 'a00000000000000000000004', email: 'operator@example.test', memberships: [membership(CLIENT_A, ['USER', 'WORKFLOW_OPERATOR'])] };
const ADMIN_B = { _id: 'a00000000000000000000005', email: 'admin-b@example.test', memberships: [membership(CLIENT_B, ['USER', 'ADMIN', 'WORKFLOW_ADMIN'])] };
const SYSADMIN = { _id: 'a00000000000000000000006', email: 'root@example.test', roles: ['SYSADMIN'], memberships: [] as any[] };

const DEFINITION = 'core.Sample@1.0.0';

const identity = (user: { _id: string; email: string }, client = CLIENT_A) => ({ userId: user._id, userEmail: user.email, partnerKey: client.key });

const waitingPointer = { id: 'p1', stepId: 1, status: 1, active: true, eventName: 'approval', eventKey: 'req-1', eventPublished: false };
const failedPointer = { id: 'p2', stepId: 2, status: 6, active: false, retryCount: 0, persistenceData: { message: 'step blew up' } };

const run = (id: string, tenantId: string, data: Record<string, any>, minutesAgo: number, pointers: any[] = []): IFakeInstanceDoc => ({
  _id: id,
  workflowDefinitionId: DEFINITION,
  version: '1.0.0',
  status: 1,
  createTime: new Date(Date.UTC(2026, 11, 1, 12, 0) - minutesAgo * 60_000),
  tenantId,
  data,
  executionPointers: pointers,
});

const RUNS: IFakeInstanceDoc[] = [
  run('run-alice', 'client-a', { inputs: { secret: 'alice-input' }, __identity: identity(ALICE) }, 1, [waitingPointer, failedPointer]),
  run('run-bob', 'client-a', { inputs: { secret: 'bob-input' }, __identity: identity(BOB) }, 2, [waitingPointer, failedPointer]),
  run('run-carol-legacy', 'client-a', { __identity: { userEmail: CAROL.email, partnerKey: 'client-a' } }, 3),
  run('run-no-identity', 'client-a', { inputs: {} }, 4),
  run('run-client-b', 'client-b', { __identity: { userId: 'b00000000000000000000009', userEmail: 'someone@example.test', partnerKey: 'client-b' } }, 5),
  // A code workflow started before identities were stamped: the engine's default tenant, no client.
  run('run-legacy-code', 'default', { anything: true }, 6),
];

describe('ReactoryWorkflowService: access to workflow runs', () => {
  let provider: any;
  let lifecycleManager: WorkflowLifecycleManager;
  let registry: any[];

  const contextFor = (user: any, partner: any = CLIENT_A): any => {
    const context: any = {
      user,
      partner,
      log: jest.fn(),
      hasRole: () => true,
      colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
    };
    context.getService = (id: string) => (id === WORKFLOW_ACCESS_SERVICE_ID
      ? new WorkflowAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] }, context)
      : undefined);
    return context;
  };

  const serviceFor = (user: any, partner?: any) => new ReactoryWorkflowService({}, contextFor(user, partner));

  const historyIds = async (user: any, partner?: any): Promise<string[]> =>
    (await serviceFor(user, partner).getWorkflowHistory(undefined, { page: 1, limit: 50 })).instances.map((i) => i.id).sort();

  beforeEach(() => {
    provider = fakeMongoInstanceProvider(RUNS);
    lifecycleManager = new WorkflowLifecycleManager();
    lifecycleManager.setPersistence(provider);
    registry = [
      { nameSpace: 'core', name: 'Sample', version: '1.0.0', category: 'workflow', component: { id: DEFINITION } },
      { nameSpace: 'core', name: 'Locked', version: '1.0.0', category: 'workflow', roles: ['ADMIN'], component: { id: 'core.Locked@1.0.0' } },
    ];
    Object.assign(mockRunner, {
      isInitialized: () => true,
      initialize: jest.fn(),
      getLifecycleManager: () => lifecycleManager,
      getRegisteredWorkflows: () => [...registry],
      getWorkflowByName: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
      getWorkflowWithId: (id: string) => registry.find((w) => `${w.nameSpace}.${w.name}@${w.version}` === id),
      getAllWorkflowInstances: () => [],
      getAllErrorStats: () => new Map([[DEFINITION, { message: 'global start failure', errorType: 'RUNTIME', count: 3 }]]),
      getConfiguration: () => undefined,
      getScheduler: () => ({ getSchedulesForWorkflow: (): any[] => [], getSchedules: (): any[] => [] }),
      pauseWorkflowInstance: jest.fn(),
      resumeWorkflowInstance: jest.fn(),
      cancelWorkflowInstance: jest.fn().mockResolvedValue(undefined),
      recordWorktreeSalvage: jest.fn().mockResolvedValue({ worktreePath: '/tmp/x' }),
      acknowledgeWorktreeSalvage: jest.fn().mockResolvedValue({ acknowledged: true }),
      publishEvent: jest.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(async () => {
    setTaskEventLoader(null);
    await lifecycleManager.stop();
  });

  describe('lists', () => {
    it('lists to an ordinary user only the runs they started, in their client', async () => {
      expect(await historyIds(ALICE)).toEqual(['run-alice']);
      expect(await historyIds(BOB)).toEqual(['run-bob']);
    });

    it('lists to an operator every run of their client and none of another client', async () => {
      expect(await historyIds(OPERATOR_A)).toEqual(['run-alice', 'run-bob', 'run-carol-legacy', 'run-no-identity']);
    });

    it('lists to an administrator of another client none of client A\'s runs', async () => {
      expect(await historyIds(ADMIN_B, CLIENT_B)).toEqual(['run-client-b']);
    });

    it('still lists an email-only run from before user ids to its initiator', async () => {
      expect(await historyIds(CAROL)).toEqual(['run-carol-legacy']);
    });

    it('scopes every list the same way: by definition, by status, search, recent', async () => {
      const alice = serviceFor(ALICE);
      expect((await alice.getWorkflowHistoryByDefinitionId(DEFINITION)).instances.map((i) => i.id)).toEqual(['run-alice']);
      expect((await alice.getWorkflowHistoryByStatus(1 as any)).instances.map((i) => i.id)).toEqual(['run-alice']);
      expect((await alice.searchWorkflowHistory('run-bob')).instances).toEqual([]);
      expect((await alice.getRecentWorkflowExecutions(10)).map((i) => i.id)).toEqual(['run-alice']);
    });

    it('lists nothing to a caller who acts in no client', async () => {
      const noClient = serviceFor(ALICE, null);
      expect((await noClient.getWorkflowHistory()).instances).toEqual([]);
      expect(await noClient.getRecentWorkflowExecutions()).toEqual([]);
      expect(provider.queryWorkflowInstances).not.toHaveBeenCalled();
      expect(provider.workflowCollection.find).not.toHaveBeenCalled();
    });

    it('always passes the caller\'s client to the persistence query', async () => {
      await serviceFor(OPERATOR_A).getWorkflowHistory();
      expect(provider.queryWorkflowInstances).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'client-a' }));
    });

    it('hangs only the caller\'s runs off a workflow (getWorkflowInstances, executionHistory)', async () => {
      const inMemory = [
        { id: 'mem-alice', workflowId: DEFINITION, metadata: { __identity: identity(ALICE) } },
        { id: 'mem-bob', workflowId: DEFINITION, metadata: { __identity: identity(BOB) } },
        { id: 'mem-none', workflowId: DEFINITION },
      ];
      jest.spyOn(lifecycleManager, 'getInstancesByWorkflowId').mockReturnValue(inMemory as any);
      expect((await serviceFor(ALICE).getWorkflowInstances({ id: DEFINITION } as any)).instances.map((i: any) => i.id)).toEqual(['mem-alice']);
      expect((await serviceFor(OPERATOR_A).getWorkflowInstances({ id: DEFINITION } as any)).instances.map((i: any) => i.id))
        .toEqual(['mem-alice', 'mem-bob', 'mem-none']);
    });
  });

  describe('reading one run', () => {
    it('answers another user\'s run exactly like an unknown run', async () => {
      const alice = serviceFor(ALICE);
      expect(await alice.getWorkflowHistoryById('run-bob')).toBeNull();
      expect(await alice.getWorkflowHistoryById('no-such-run')).toBeNull();

      const refused = await alice.getWorkflowInstance('run-bob').catch((e: Error) => e.message);
      const unknown = await alice.getWorkflowInstance('no-such-run').catch((e: Error) => e.message);
      expect(String(refused).replace('run-bob', '<id>')).toBe(String(unknown).replace('no-such-run', '<id>'));
    });

    it('reads the caller\'s own run, and an operator reads any run of their client', async () => {
      expect((await serviceFor(ALICE).getWorkflowHistoryById('run-alice'))?.data.inputs).toEqual({ secret: 'alice-input' });
      expect(((await serviceFor(ALICE).getWorkflowInstance('run-alice')) as any).input).toEqual({ secret: 'alice-input' });
      expect(await serviceFor(OPERATOR_A).getWorkflowHistoryById('run-bob')).not.toBeNull();
    });

    it('refuses an administrator of another client', async () => {
      expect(await serviceFor(ADMIN_B, CLIENT_B).getWorkflowHistoryById('run-alice')).toBeNull();
      await expect(serviceFor(ADMIN_B, CLIENT_B).getWorkflowInstance('run-alice')).rejects.toThrow('not found');
    });

    it('shows a run with no identity to administrators and operators only', async () => {
      expect(await serviceFor(ALICE).getWorkflowHistoryById('run-no-identity')).toBeNull();
      expect(await serviceFor(OPERATOR_A).getWorkflowHistoryById('run-no-identity')).not.toBeNull();
      // It belongs to client A by its tenant, so another client's administrator is refused.
      expect(await serviceFor(ADMIN_B, CLIENT_B).getWorkflowHistoryById('run-no-identity')).toBeNull();
      // With the engine's default tenant it names no client: administrators and
      // operators of any client may read it, ordinary users may not.
      expect(await serviceFor(ALICE).getWorkflowHistoryById('run-legacy-code')).toBeNull();
      expect(await serviceFor(OPERATOR_A).getWorkflowHistoryById('run-legacy-code')).not.toBeNull();
      expect(await serviceFor(ADMIN_B, CLIENT_B).getWorkflowHistoryById('run-legacy-code')).not.toBeNull();
    });

    it('shows an email-only run to the user with that email, and to nobody else without a role', async () => {
      expect(await serviceFor(CAROL).getWorkflowHistoryById('run-carol-legacy')).not.toBeNull();
      expect(await serviceFor(ALICE).getWorkflowHistoryById('run-carol-legacy')).toBeNull();
    });

    it('lets a platform role read any run', async () => {
      expect(await serviceFor(SYSADMIN, CLIENT_B).getWorkflowHistoryById('run-alice')).not.toBeNull();
    });
  });

  describe('the log of a run', () => {
    it('gives the log only for a run the caller may read', async () => {
      expect(await serviceFor(ALICE).getWorkflowInstanceLogAccess('run-bob')).toEqual({ permitted: false, definitionId: DEFINITION });
      expect(await serviceFor(ALICE).getWorkflowInstanceLogAccess('run-alice')).toEqual({ permitted: true, definitionId: DEFINITION });
      expect((await serviceFor(ADMIN_B, CLIENT_B).getWorkflowInstanceLogAccess('run-alice')).permitted).toBe(false);
      expect((await serviceFor(OPERATOR_A).getWorkflowInstanceLogAccess('run-bob')).permitted).toBe(true);
    });

    it('gives the log of a run no longer in the live collection only to administrators and operators', async () => {
      expect(await serviceFor(ALICE).getWorkflowInstanceLogAccess('archived-run')).toEqual({ permitted: false, definitionId: null });
      expect(await serviceFor(OPERATOR_A).getWorkflowInstanceLogAccess('archived-run')).toEqual({ permitted: true, definitionId: null });
    });
  });

  describe('controlling one run', () => {
    const controls: Array<[string, (svc: ReactoryWorkflowService, id: string) => Promise<any>, string]> = [
      ['pause', (svc, id) => svc.pauseWorkflowInstance(id), 'pauseWorkflowInstance'],
      ['resume', (svc, id) => svc.resumeWorkflowInstance(id), 'resumeWorkflowInstance'],
      ['cancel', (svc, id) => svc.cancelWorkflowInstance(id, 'stop'), 'cancelWorkflowInstance'],
      ['record salvage', (svc, id) => svc.recordWorkflowSalvage(id, { worktreePath: '/tmp/x' }), 'recordWorktreeSalvage'],
      ['acknowledge salvage', (svc, id) => svc.acknowledgeWorkflowSalvage(id, {}), 'acknowledgeWorktreeSalvage'],
      ['signal', (svc, id) => svc.signalWorkflowInstance(id, { ok: true }), 'publishEvent'],
    ];

    it.each(controls)('%s: refuses another user\'s run as not found, without touching the runner', async (_name, act, runnerMethod) => {
      const result = await act(serviceFor(ALICE), 'run-bob');
      expect(result.success).toBe(false);
      expect(result.message).toContain('not found');
      expect(mockRunner[runnerMethod]).not.toHaveBeenCalled();
    });

    it.each(controls)('%s: refuses an administrator of another client', async (_name, act, runnerMethod) => {
      const result = await act(serviceFor(ADMIN_B, CLIENT_B), 'run-alice');
      expect(result.success).toBe(false);
      expect(mockRunner[runnerMethod]).not.toHaveBeenCalled();
    });

    it.each(controls)('%s: allowed to an operator of the run\'s client', async (_name, act, runnerMethod) => {
      const result = await act(serviceFor(OPERATOR_A), 'run-bob');
      expect(result.success).toBe(true);
      expect(mockRunner[runnerMethod]).toHaveBeenCalled();
    });

    it('signals under the run\'s own tenant', async () => {
      await serviceFor(BOB).signalWorkflowInstance('run-bob', { ok: true });
      expect(mockRunner.publishEvent).toHaveBeenCalledWith('approval', 'req-1', { ok: true }, undefined, 'client-a');
    });

    it('refuses an ordinary user control of a run that cannot be loaded; an operator still reaches the runner', async () => {
      expect((await serviceFor(ALICE).cancelWorkflowInstance('missing')).success).toBe(false);
      expect(mockRunner.cancelWorkflowInstance).not.toHaveBeenCalled();
      expect((await serviceFor(OPERATOR_A).cancelWorkflowInstance('missing')).success).toBe(true);
      expect(mockRunner.cancelWorkflowInstance).toHaveBeenCalledWith('missing');
    });
  });

  describe('publishing an event', () => {
    it('publishes under the caller\'s client by default', async () => {
      const result = await serviceFor(ALICE).publishWorkflowEvent('approval', 'req-1', { ok: true });
      expect(result.success).toBe(true);
      expect(mockRunner.publishEvent).toHaveBeenCalledWith('approval', 'req-1', { ok: true }, undefined, 'client-a');
    });

    it('refuses to publish into another client', async () => {
      const result = await serviceFor(OPERATOR_A).publishWorkflowEvent('approval', 'req-1', {}, 'client-b');
      expect(result.success).toBe(false);
      expect(mockRunner.publishEvent).not.toHaveBeenCalled();
    });

    it('lets a platform role publish into any client', async () => {
      const result = await serviceFor(SYSADMIN, CLIENT_A).publishWorkflowEvent('approval', 'req-1', {}, 'client-b');
      expect(result.success).toBe(true);
    });

    it('publishes a task completion into the task\'s run when the caller is the task\'s user', async () => {
      // Bob completes a task raised for him by a run that belongs to client B
      // (for example a schedule's run). He may not read that run.
      setTaskEventLoader(async (taskId) => (taskId === 'task-1' ? { user: BOB._id, instanceId: 'run-client-b' } : null));
      const bob = serviceFor(BOB);
      expect(await bob.getWorkflowHistoryById('run-client-b')).toBeNull();

      const result = await bob.publishWorkflowEvent(TASK_COMPLETED_EVENT, 'task-1', { approved: true });
      expect(result.success).toBe(true);
      expect(mockRunner.publishEvent).toHaveBeenCalledWith(TASK_COMPLETED_EVENT, 'task-1', { approved: true }, undefined, 'client-b');
    });

    it('does not do so for someone else\'s task', async () => {
      setTaskEventLoader(async () => ({ user: BOB._id, instanceId: 'run-client-b' }));
      const result = await serviceFor(ALICE).publishWorkflowEvent(TASK_COMPLETED_EVENT, 'task-1', {});
      // Falls back to the ordinary rule: Alice's own client.
      expect(result.success).toBe(true);
      expect(mockRunner.publishEvent).toHaveBeenCalledWith(TASK_COMPLETED_EVENT, 'task-1', {}, undefined, 'client-a');
    });
  });

  describe('statistics, status and errors', () => {
    it('counts execution statistics over the caller\'s client only', async () => {
      const stats = await serviceFor(ALICE).getWorkflowExecutionStats();
      expect(provider.getWorkflowInstanceStats).toHaveBeenCalledWith({ tenantId: 'client-a' });
      expect(stats.total).toBe(4);
      expect((await serviceFor(ADMIN_B, CLIENT_B).getWorkflowExecutionStats()).total).toBe(1);
    });

    it('counts registry statistics over the caller\'s client only', async () => {
      await serviceFor(ALICE).getWorkflows(undefined, { page: 1, limit: 10 }, { includeStatistics: true });
      expect(provider.getWorkflowInstanceStats).toHaveBeenCalledWith({ tenantId: 'client-a' });
    });

    it('reports a workflow the caller may not view like an unknown one, in status and errors', async () => {
      const alice = serviceFor(ALICE);
      const locked = await alice.getWorkflowStatus('core.Locked@1.0.0');
      const unknown = await alice.getWorkflowStatus('core.NoSuch@1.0.0');
      expect(locked).toEqual(unknown);
      expect(await alice.getWorkflowErrors('core.Locked@1.0.0')).toEqual([]);
    });

    it('shows an ordinary user the step failures of their own runs only, and no global error counts', async () => {
      const errors = await serviceFor(ALICE).getWorkflowErrors(DEFINITION);
      expect(errors.map((e) => e.message)).toEqual(['[Instance run-alice] step blew up']);
    });

    it('shows an operator every run\'s step failures in their client, and the global error counts', async () => {
      const errors = await serviceFor(OPERATOR_A).getWorkflowErrors(DEFINITION);
      expect(errors.map((e) => e.message)).toEqual([
        'global start failure',
        '[Instance run-alice] step blew up',
        '[Instance run-bob] step blew up',
      ]);
    });
  });
});
