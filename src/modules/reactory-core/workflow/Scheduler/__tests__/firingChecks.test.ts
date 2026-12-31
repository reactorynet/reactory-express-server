/**
 * WP-41: the checks made each time an owned schedule fires.
 *
 * A real scheduler fires schedules from the in-memory schedule store with the
 * real checks (`defaultFiringCheckDependencies`): the owner and client are
 * loaded through the workflow identity loaders, the owner's right to run the
 * workflow is decided by a real `core.WorkflowAccessService`, and a disable
 * goes through the real notice handler, whose notification and audit writers
 * are recorded here. The cron only fires when a test says so, and the clock is
 * the test's.
 */
jest.mock('node-cron', () => require('./support/fakes').fakeCron);

jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import { WorkflowScheduler } from '../Scheduler';
import { MongoScheduleStore, WorkflowScheduleInput } from '../MongoScheduleStore';
import { defaultFiringCheckDependencies, createScheduleFiringCheck, checkScheduleMayFire } from '../firingChecks';
import { createScheduleDisabledHandler } from '../scheduleNotices';
import { resetScheduleOwnerLookups, setScheduleOwnerLookups } from '../scheduleOwner';
import { SCHEDULE_LIMITS_SETTING_NAME } from '../scheduleLimits';
import { resetWorkflowIdentityLoaders, setWorkflowIdentityLoaders } from '../../YamlFlow/execution/WorkflowIdentity';
import { selectWorkflowByName } from '../../../services/Workflow/workflowAccess';
import { createClock, FakeFileScheduleStore, isLive } from './support/fakes';
import { createInMemorySchedulerLockModel, createInMemoryWorkflowScheduleModel } from './support/inMemoryScheduleModels';
import { setUserWorkflowsSwitchLookup } from '../../definitions/userWorkflowsSwitch';

// User-owned workflows are on in every client of this suite (WP-62); the
// switch has its own tests in definitions/__tests__/userWorkflowsSwitch.test.ts.
beforeAll(() => setUserWorkflowsSwitchLookup(async () => true));
afterAll(() => setUserWorkflowsSwitchLookup(null));

const CLIENT = {
  _id: 'ca2000000000000000000000',
  key: 'client-a',
  settings: [] as Array<{ name: string; data: any }>,
  getSetting(name: string, defaultValue: any = null) {
    return this.settings.find((setting: { name: string }) => setting.name === name) || { data: defaultValue };
  },
};

const membership = (roles: string[], enabled = true) => ({
  clientId: CLIENT._id, organizationId: null as string | null, businessUnitId: null as string | null, roles, enabled,
});

describe('firing checks for owned schedules', () => {
  let users: Record<string, any>;
  let registry: any[];
  let runner: any;
  let scheduler: WorkflowScheduler;
  let store: MongoScheduleStore;
  let model: ReturnType<typeof createInMemoryWorkflowScheduleModel>;
  let clock: ReturnType<typeof createClock>;
  let notifications: Array<{ ownerId: string; notice: any }>;
  let audit: { logAuditEvent: jest.Mock };
  let findUserById: jest.Mock;
  /** Instances the engine persistence reports, for the concurrency limit. */
  let activeInstances: any[];

  const ownedInput = (owner: any, overrides: Partial<WorkflowScheduleInput> = {}): WorkflowScheduleInput => ({
    name: 'Weekly report',
    workflow: { nameSpace: 'team', name: 'Report' },
    schedule: { cron: '0 * * * *' },
    properties: { audience: 'me' },
    ownerId: owner._id,
    clientId: CLIENT._id,
    clientKey: CLIENT.key,
    ...overrides,
  });

  const fire = async (scheduleId: string) => {
    const task = scheduler.getSchedule(scheduleId)?.task;
    expect(isLive(task)).toBe(true);
    await task.fire();
  };

  beforeEach(async () => {
    CLIENT.settings = [];
    users = {
      alice: { _id: 'a20000000000000000000001', email: 'alice@example.test', memberships: [membership(['USER', 'REPORTER'])] },
      admin: { _id: 'a20000000000000000000002', email: 'admin@example.test', memberships: [membership(['USER', 'WORKFLOW_ADMIN'])] },
    };
    registry = [
      { nameSpace: 'team', name: 'Report', version: '1.0.0', category: 'workflow', roles: ['REPORTER'], component: { id: 'team.Report@1.0.0' } },
    ];
    findUserById = jest.fn(async (id: string) => Object.values(users).find((user) => user._id === id) ?? null);
    setWorkflowIdentityLoaders({
      findUserById,
      findUserByEmail: async () => null,
      findClientByKey: async (key: string) => (key === CLIENT.key ? (CLIENT as any) : null),
    });
    setScheduleOwnerLookups({ findTeamIds: async () => [], findBusinessUnits: async () => [] });

    clock = createClock(new Date('2026-12-01T08:00:30.000Z'));
    model = createInMemoryWorkflowScheduleModel();
    store = new MongoScheduleStore({ model, now: clock.now });
    activeInstances = [];
    runner = {
      context: {},
      getWorkflowByName: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
      startWorkflow: jest.fn(async () => 'instance-1'),
      // What the default concurrency count reads: the engine's persistence.
      persistence: {
        queryWorkflowInstances: jest.fn(async (query: any) => ({
          instances: activeInstances.filter((instance) => query.status.includes(instance.status) && instance.tenantId === query.tenantId),
          total: activeInstances.length,
        })),
      },
    };
    notifications = [];
    audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };
    scheduler = new WorkflowScheduler(runner, {
      fileStore: new FakeFileScheduleStore(),
      databaseStore: store,
      lockModel: createInMemorySchedulerLockModel(),
      firingCheck: createScheduleFiringCheck(defaultFiringCheckDependencies(runner)),
      onScheduleDisabled: createScheduleDisabledHandler({
        notifyOwner: async (ownerId, notice) => { notifications.push({ ownerId, notice }); },
        audit,
      }),
      syncIntervalMs: 0,
      now: clock.now,
      podId: 'pod-1',
    });
  });

  afterEach(async () => {
    await scheduler.stop();
    resetWorkflowIdentityLoaders();
    resetScheduleOwnerLookups();
  });

  const createAndStart = async (owner: any, overrides: Partial<WorkflowScheduleInput> = {}) => {
    const stored = await store.create(ownedInput(owner, overrides));
    if (!scheduler.isInitialized()) await scheduler.initialize();
    await scheduler.refreshDatabaseSchedule(stored.config.id);
    return stored.config.id;
  };

  const expectDisabled = async (scheduleId: string, reason: RegExp) => {
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    const doc = model.all()[0];
    expect(doc.schedule.enabled).toBe(false);
    expect(doc.disabledReason).toMatch(reason);
    expect(doc.runCount).toBe(0);
    expect(scheduler.getSchedule(scheduleId)?.task).toBeNull();

    expect(notifications).toHaveLength(1);
    expect(notifications[0].ownerId).toBe(users.alice._id);
    expect(notifications[0].notice.title).toBe('Schedule "Weekly report" was disabled');
    expect(notifications[0].notice.text).toMatch(reason);
    expect(notifications[0].notice.details).toEqual({
      kind: 'workflow_schedule.disabled', scheduleId, workflowId: 'team.Report', reason: doc.disabledReason,
    });
    expect(JSON.stringify(notifications)).not.toContain('audience');

    expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'workflow_schedule.system_disable',
      actorType: 'system',
      resourceType: 'workflow_schedule',
      resourceId: scheduleId,
      user: users.alice._id,
      organizationId: CLIENT._id,
      metadata: expect.objectContaining({ reason: doc.disabledReason }),
    }));
  };

  it('fires as the owner, in the schedule\'s client, when every check passes', async () => {
    const id = await createAndStart(users.alice);
    await fire(id);
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
    const [workflowId, version, data, , identity, origin] = runner.startWorkflow.mock.calls[0];
    expect([workflowId, version]).toEqual(['team.Report@1.0.0', '1.0.0']);
    expect(identity).toEqual({ userId: users.alice._id, partnerKey: CLIENT.key });
    expect(origin).toEqual({ kind: 'schedule', scheduleId: id });
    expect(data).toMatchObject({ audience: 'me', scheduleId: id });
    expect(notifications).toEqual([]);
  });

  it('disables the schedule, runs nothing and tells the owner when the owner was deleted', async () => {
    const id = await createAndStart(users.alice);
    users.alice.deleted = true;
    await fire(id);
    await expectDisabled(id, /owner has been deleted/);
  });

  it('does the same when the owner no longer exists', async () => {
    const id = await createAndStart(users.alice);
    const aliceId = users.alice._id;
    delete users.alice;
    users.ghost = { _id: 'not-alice' };
    await fire(id);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    expect(model.all()[0].disabledReason).toMatch(/owner no longer exists/);
    expect(notifications.map((n) => n.ownerId)).toEqual([aliceId]);
  });

  it('does the same when the owner\'s membership of the client is disabled', async () => {
    const id = await createAndStart(users.alice);
    users.alice.memberships[0].enabled = false;
    await fire(id);
    await expectDisabled(id, /no longer has an enabled membership in client "client-a"/);
  });

  it('does the same when the owner may no longer run the workflow', async () => {
    const id = await createAndStart(users.alice);
    users.alice.memberships[0].roles = ['USER'];
    await fire(id);
    await expectDisabled(id, /owner may no longer run workflow team\.Report/);
  });

  it('only skips the firing, without disabling or notifying, when the owner cannot be looked up', async () => {
    const id = await createAndStart(users.alice);
    findUserById.mockRejectedValueOnce(new Error('database unreachable'));
    await fire(id);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    expect(model.all()[0]).toMatchObject({ disabledReason: null, schedule: expect.objectContaining({ enabled: true }) });
    expect(isLive(scheduler.getSchedule(id)?.task)).toBe(true);
    expect(notifications).toEqual([]);

    // The next slot, with the database back, runs.
    clock.advance(60 * 60_000);
    await fire(id);
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
  });

  it('only skips the firing when the workflow is not registered on this server', async () => {
    const id = await createAndStart(users.alice, { workflow: { nameSpace: 'team', name: 'Report', version: '9.0.0' } });
    await fire(id);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    expect(model.all()[0].disabledReason).toBeNull();
    expect(notifications).toEqual([]);
  });

  describe('limits', () => {
    it('skips a firing sooner than the minimum interval after the last one', async () => {
      // Written straight to the store, past the create-time check, as if the
      // client had raised its minimum since.
      CLIENT.settings.push({ name: SCHEDULE_LIMITS_SETTING_NAME, data: { minIntervalMinutes: 30 } });
      const id = await createAndStart(users.alice, { schedule: { cron: '*/10 * * * *' } });
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
      clock.advance(10 * 60_000);
      await fire(id);
      clock.advance(10 * 60_000);
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
      clock.advance(10 * 60_000);
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(2);
      expect(model.all()[0].disabledReason).toBeNull();
      expect(notifications).toEqual([]);
    });

    it('skips a firing while as many runs of the schedule as the limit allows are in progress', async () => {
      const id = await createAndStart(users.alice);
      // Another schedule's run, and a finished run of this one, do not count.
      activeInstances = [
        { tenantId: CLIENT.key, status: 0, data: { __origin: { kind: 'schedule', scheduleId: 'db:000000000000000000000000' } } },
      ];
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(1);

      activeInstances.push({ tenantId: CLIENT.key, status: 1, data: { __origin: { kind: 'schedule', scheduleId: id } } });
      clock.advance(60 * 60_000);
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
      expect(runner.persistence.queryWorkflowInstances).toHaveBeenLastCalledWith({
        tenantId: CLIENT.key, workflowDefinitionId: 'team.Report@*', status: [0, 1], take: 500,
      });

      // The client allows two at once.
      CLIENT.settings.push({ name: SCHEDULE_LIMITS_SETTING_NAME, data: { maxConcurrent: 2 } });
      await store.update(id, { maxConcurrent: 2 });
      await scheduler.refreshDatabaseSchedule(id);
      clock.advance(60 * 60_000);
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(2);
      expect(notifications).toEqual([]);
    });

    it('does not limit a schedule whose owner administers workflows in the client', async () => {
      const id = await createAndStart(users.admin, { schedule: { cron: '* * * * *' } });
      activeInstances = [{ tenantId: CLIENT.key, status: 0, data: { __origin: { kind: 'schedule', scheduleId: id } } }];
      await fire(id);
      clock.advance(60_000);
      await fire(id);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(2);
    });
  });

  it('does not check a file schedule', async () => {
    const files = new FakeFileScheduleStore();
    files.save({ id: 'nightly', name: 'Nightly', workflow: { id: 'team.Report@1.0.0' }, schedule: { cron: '0 2 * * *', enabled: true } } as any);
    const loadOwner = jest.fn();
    const fileScheduler = new WorkflowScheduler(runner, {
      fileStore: files,
      databaseStore: null,
      lockModel: createInMemorySchedulerLockModel(),
      firingCheck: createScheduleFiringCheck({ ...defaultFiringCheckDependencies(runner), loadOwner }),
      syncIntervalMs: 0,
      now: clock.now,
    });
    await fileScheduler.initialize();
    await fileScheduler.getSchedule('nightly')?.task.fire();
    await fileScheduler.stop();
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
    expect(loadOwner).not.toHaveBeenCalled();
  });

  it('refuses outright when the check itself is handed an owner it cannot load', async () => {
    await expect(checkScheduleMayFire({
      scheduleId: 'db:000000000000000000000001', source: 'database', ownerId: users.alice._id,
      clientId: CLIENT._id, clientKey: 'gone-client', workflow: { nameSpace: 'team', name: 'Report' }, slot: clock.now(),
    }, defaultFiringCheckDependencies(runner))).resolves.toEqual({
      allow: false, disable: true, reason: 'The schedule\'s client "gone-client" does not exist',
    });
  });
});

describe('a user-owned workflow disabled or deleted after registration (WP-32)', () => {
  const owner = { principal: { userId: 'a90000000000000000000001' }, isWorkflowAdmin: false, client: null } as any;
  const input = (version?: string) => ({
    scheduleId: 'db:aa0000000000000000000001',
    source: 'database' as const,
    ownerId: 'a90000000000000000000001',
    clientId: 'ca9000000000000000000000',
    clientKey: 'client-a',
    workflow: { nameSpace: 'user-a90000000000000000000002', name: 'Greeter', ...(version ? { version } : {}) },
    slot: new Date('2026-12-14T09:00:00.000Z'),
  });
  const retired = { nameSpace: 'user-a90000000000000000000002', name: 'Greeter', version: '1.0.0', origin: 'user', retired: { reason: 'deleted', at: new Date() } };
  const deps = (registry: any[]) => ({
    findWorkflow: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
    mayExecute: jest.fn(async () => true),
    loadOwner: jest.fn(async () => owner),
    countActiveRuns: jest.fn(async () => 0),
    findRetiredWorkflow: (nameSpace: string, name: string, version?: string) => registry.find((entry) =>
      entry.nameSpace === nameSpace && entry.name === name && (!version || entry.version === version) && entry.retired),
  });

  it('disables the schedule, naming why', async () => {
    await expect(checkScheduleMayFire(input(), deps([retired]))).resolves.toEqual({
      allow: false, disable: true, reason: 'The owner may no longer run workflow user-a90000000000000000000002.Greeter: it was deleted',
    });
    await expect(checkScheduleMayFire(input('1.0.0'), deps([retired, { ...retired, version: '1.0.1', retired: null }]))).resolves
      .toMatchObject({ allow: false, disable: true });
  });

  it('still only skips a workflow this server has never seen', async () => {
    await expect(checkScheduleMayFire(input(), deps([]))).resolves.toMatchObject({ allow: false, disable: false });
  });

  it('finds retired entries through the runner by default', () => {
    const dependencies = defaultFiringCheckDependencies({
      getWorkflowByName: () => undefined,
      getRegisteredWorkflows: () => [retired, { ...retired, name: 'Other', retired: null }],
    });
    expect(dependencies.findRetiredWorkflow?.('user-a90000000000000000000002', 'Greeter')).toBe(retired);
    expect(dependencies.findRetiredWorkflow?.('user-a90000000000000000000002', 'Greeter', '2.0.0')).toBeUndefined();
    expect(dependencies.findRetiredWorkflow?.('user-a90000000000000000000002', 'Other')).toBeUndefined();
  });
});

describe('a schedule on a user-owned workflow that belongs to someone else (WP-35)', () => {
  const SCHEDULE_OWNER = 'a90000000000000000000001';
  const WORKFLOW_OWNER = 'a90000000000000000000002';
  const owner = { principal: { userId: SCHEDULE_OWNER }, isWorkflowAdmin: false, client: null } as any;
  const input = (nameSpace: string, version?: string) => ({
    scheduleId: 'db:aa0000000000000000000002',
    source: 'database' as const,
    ownerId: SCHEDULE_OWNER,
    clientId: 'ca9000000000000000000000',
    clientKey: 'client-a',
    workflow: { nameSpace, name: 'Greeter', ...(version ? { version } : {}) },
    slot: new Date('2026-12-14T09:00:00.000Z'),
  });
  const entry = (ownerId: string | null, version = '1.0.0') => ({
    nameSpace: ownerId ? `user-${ownerId}` : 'team', name: 'Greeter', version,
    ...(ownerId ? { origin: 'user', ownerId, clientKey: 'client-a' } : {}),
  });
  const deps = (registry: any[]) => ({
    findWorkflow: (nameSpace: string, name: string, version?: string) => selectWorkflowByName(registry, nameSpace, name, version),
    mayExecute: jest.fn(async () => true),
    loadOwner: jest.fn(async () => owner),
    countActiveRuns: jest.fn(async () => 0),
  });

  it('disables one that names no version, naming why, and runs nothing', async () => {
    const registry = [entry(WORKFLOW_OWNER), entry(WORKFLOW_OWNER, '1.0.1')];
    const dependencies = deps(registry);
    await expect(checkScheduleMayFire(input(`user-${WORKFLOW_OWNER}`), dependencies)).resolves.toEqual({
      allow: false,
      disable: true,
      reason: `Workflow user-${WORKFLOW_OWNER}.Greeter belongs to someone else and this schedule names no version of it; `
        + 'its owner has to choose the version it runs before it can fire again',
    });
    expect(dependencies.countActiveRuns).not.toHaveBeenCalled();
  });

  it('fires one pinned to a version, and the owner\'s own and platform schedules without one', async () => {
    const registry = [entry(WORKFLOW_OWNER), entry(WORKFLOW_OWNER, '1.0.1'), entry(SCHEDULE_OWNER), entry(null)];
    await expect(checkScheduleMayFire(input(`user-${WORKFLOW_OWNER}`, '1.0.0'), deps(registry))).resolves.toEqual({ allow: true });
    await expect(checkScheduleMayFire(input(`user-${SCHEDULE_OWNER}`), deps(registry))).resolves.toEqual({ allow: true });
    await expect(checkScheduleMayFire(input('team'), deps(registry))).resolves.toEqual({ allow: true });
  });
});
