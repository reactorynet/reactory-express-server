/**
 * WP-41: personal schedules through the GraphQL resolvers.
 *
 * The resolvers' role gate is now open to every signed-in user for the
 * schedule mutations and the caller's own schedule queries; the decision is
 * the real ReactoryWorkflowService's, here over the owned-schedule world
 * (real scheduler, schedule store on the in-memory model, real access service
 * and keychain). The new WorkflowSchedule fields are resolved by the real
 * property resolvers.
 */
jest.mock('node-cron', () => require('../../../workflow/Scheduler/__tests__/support/fakes').fakeCron);

jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ logAuditEvent: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import WorkflowResolver, { SCHEDULE_CHANGE_ROLES } from '../WorkflowResolver';
import { createInMemoryWorkflowScheduleModel } from '../../../workflow/Scheduler/__tests__/support/inMemoryScheduleModels';
import { createOwnedScheduleWorld, IOwnedScheduleWorld, ITestUser } from '../../../services/Workflow/__tests__/support/ownedScheduleHarness';

describe('WorkflowResolver: personal schedules', () => {
  let world: IOwnedScheduleWorld;
  let resolver: WorkflowResolver;
  let model: ReturnType<typeof createInMemoryWorkflowScheduleModel>;
  let token: string;

  /** A request context, with the user service the owner field uses. */
  const ctx = (user: ITestUser | null, client = world.clientA) => {
    const context = world.contextFor(user, client);
    const getService = context.getService;
    context.getService = (id: string) => (id === 'core.UserService@1.0.0'
      ? { findUserById: async (userId: string) => Object.values(world.users).find((u) => u._id === userId) ?? null }
      : getService(id));
    return context;
  };

  /** Call a resolver; the role gate throws synchronously, so wrap it. */
  const call = async <T>(fn: () => Promise<T> | T): Promise<T> => fn();

  const createAsAlice = () => call(() => resolver.createWorkflowSchedule({}, {
    config: {
      name: 'Weekly report',
      workflow: { id: 'team.Report' },
      schedule: { cron: '0 9 * * 1' },
      properties: { token: { $secret: 'report.token' } },
    } as any,
  }, ctx(world.users.alice)));

  /** The new fields of a schedule, as GraphQL resolves them for `user`. */
  const fieldsFor = async (schedule: any, user: ITestUser) => {
    const context = ctx(user);
    return {
      kind: resolver.scheduleKind(schedule, {}, context),
      source: resolver.scheduleSource(schedule, {}, context),
      isMine: resolver.scheduleIsMine(schedule, {}, context),
      secretNames: resolver.scheduleSecretNames(schedule, {}, context),
      disabledReason: resolver.scheduleDisabledReason(schedule, {}, context),
      owner: (await resolver.scheduleOwner(schedule, {}, context))?._id ?? null,
    };
  };

  beforeEach(async () => {
    model = createInMemoryWorkflowScheduleModel();
    world = await createOwnedScheduleWorld(model);
    token = world.secretValue('report');
    await world.setSecret(world.users.alice, world.clientA, 'report.token', token);
    resolver = new WorkflowResolver();
  });

  afterEach(async () => {
    await world.stop();
  });

  it('opens the schedule mutations to signed-in users; the service decides', () => {
    expect(SCHEDULE_CHANGE_ROLES).toEqual(['USER', 'ADMIN', 'WORKFLOW_ADMIN']);
  });

  it('lets a user create a personal schedule and resolves its ownership fields', async () => {
    const created: any = await createAsAlice();
    expect(created).toMatchObject({ kind: 'PERSONAL', isMine: true, properties: { token: { $secret: 'report.token' } } });
    expect(await fieldsFor(created, world.users.alice)).toEqual({
      kind: 'PERSONAL', source: 'DATABASE', isMine: true, secretNames: ['report.token'], disabledReason: null, owner: world.users.alice._id,
    });
    expect(JSON.stringify(created)).not.toContain(token);

    const mine: any = await call(() => resolver.getMyWorkflowSchedules({}, { pagination: { page: 1, limit: 5 } }, ctx(world.users.alice)));
    expect(mine.schedules.map((s: any) => s.id)).toEqual([created.id]);
    expect(await call(() => resolver.getMyWorkflowSchedule({}, { id: created.id }, ctx(world.users.alice)))).toMatchObject({ id: created.id });
  });

  it('gives another user nothing to see or act on', async () => {
    const created: any = await createAsAlice();
    const bob = ctx(world.users.bob);
    expect((await call(() => resolver.getMyWorkflowSchedules({}, {}, bob)) as any).schedules).toEqual([]);
    expect(await call(() => resolver.getMyWorkflowSchedule({}, { id: created.id }, bob))).toBeNull();
    await expect(call(() => resolver.updateWorkflowSchedule({}, { scheduleId: created.id, updates: { name: 'x' } as any }, bob))).rejects.toThrow(/not found/);
    for (const operation of ['deleteWorkflowSchedule', 'startSchedule', 'stopSchedule'] as const) {
      const result: any = await call(() => (resolver as any)[operation]({}, { scheduleId: created.id }, bob));
      expect(result).toMatchObject({ success: false, message: expect.stringMatching(/not found/) });
    }
    // An operator's schedule list does not include it either.
    const listed: any = await call(() => resolver.getWorkflowSchedules({}, { pagination: { page: 1, limit: 50 } }, ctx(world.users.operator)));
    expect(listed.schedules.map((s: any) => s.id)).not.toContain(created.id);
    expect(model.all()).toHaveLength(1);
    expect(model.all()[0]).toMatchObject({ name: 'Weekly report', deletedAt: null });
  });

  it('lets a workflow admin of the client list it with its owner, and an admin of another client not', async () => {
    const created: any = await createAsAlice();
    const listed: any = await call(() => resolver.getWorkflowSchedules({}, { pagination: { page: 1, limit: 50 } }, ctx(world.users.wfAdmin)));
    const seen = listed.schedules.find((s: any) => s.id === created.id);
    expect(seen.properties).toEqual({ token: { $secret: 'report.token' } });
    expect(await fieldsFor(seen, world.users.wfAdmin)).toMatchObject({ isMine: false, owner: world.users.alice._id, kind: 'PERSONAL' });
    expect(await call(() => resolver.deleteWorkflowSchedule({}, { scheduleId: created.id }, ctx(world.users.adminB, world.clientB))))
      .toMatchObject({ success: false });
    expect(await call(() => resolver.deleteWorkflowSchedule({}, { scheduleId: created.id }, ctx(world.users.wfAdmin))))
      .toMatchObject({ success: true });
  });

  it('refuses a run-as user, a user without the permission, and a caller without a role', async () => {
    await expect(call(() => resolver.createWorkflowSchedule({}, {
      config: { name: 'x', workflow: { id: 'team.Report' }, schedule: { cron: '0 9 * * 1' }, runAs: { email: 'robot@example.test' } } as any,
    }, ctx(world.users.alice)))).rejects.toThrow(/always runs as its owner/);
    await expect(call(() => resolver.createWorkflowSchedule({}, {
      config: { name: 'x', workflow: { id: 'core.Open' }, schedule: { cron: '0 9 * * 1' } } as any,
    }, ctx(world.users.alice)))).rejects.toThrow(/not permitted/);
    // No membership in the client at all: the role gate refuses before the service.
    await expect(call(() => resolver.createWorkflowSchedule({}, {
      config: { name: 'x', workflow: { id: 'team.Report' }, schedule: { cron: '0 9 * * 1' } } as any,
    }, ctx(world.users.alice, world.clientB)))).rejects.toThrow(/does not have permissions to execute createWorkflowSchedule/);
    expect(model.all()).toEqual([]);
  });

  it('keeps reloading schedule files for workflow administrators', async () => {
    await expect(call(() => resolver.reloadSchedules({}, {}, ctx(world.users.alice)))).rejects.toThrow(/does not have permissions to execute reloadSchedules/);
    await expect(call(() => resolver.reloadSchedules({}, {}, ctx(world.users.wfAdmin)))).resolves.toMatchObject({ success: true });
  });

  it('reports a platform schedule as such', async () => {
    const listed: any = await call(() => resolver.getWorkflowSchedules({}, { pagination: { page: 1, limit: 50 } }, ctx(world.users.wfAdmin)));
    const platform = listed.schedules.find((s: any) => s.id === 'nightly-report');
    expect(await fieldsFor(platform, world.users.wfAdmin)).toEqual({
      kind: 'PLATFORM', source: 'FILE', isMine: false, secretNames: [], disabledReason: null, owner: null,
    });
  });
});
