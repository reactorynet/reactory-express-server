/**
 * WP-40: the database schedule store, and the scheduler running file and
 * database schedules, against the in-memory models.
 *
 * The scenarios live in `support/scheduleScenarios.ts`; the same scenarios run
 * against a real MongoDB in `ScheduleStore.mongo.test.ts`.
 */
import {
  createInMemorySchedulerLockModel,
  createInMemoryWorkflowScheduleModel,
  InMemoryWorkflowScheduleModel,
} from './support/inMemoryScheduleModels';
import { describeScheduleStore, describeSchedulerWithStores, ScheduleHarness } from './support/scheduleScenarios';
import { documentIdOf, databaseScheduleId, isDatabaseScheduleId } from '../ScheduleStore';
import { MongoScheduleStore } from '../MongoScheduleStore';
import { scheduleSyncIntervalMs, DEFAULT_SCHEDULE_SYNC_INTERVAL_MS, WorkflowScheduler } from '../Scheduler';
import { checkScheduleMayFire } from '../firingChecks';
import WorkflowSchedule from '../../../models/WorkflowSchedule';
import { createFakeRunner } from './support/fakes';

jest.mock('node-cron', () => require('./support/fakes').fakeCron);

jest.mock('@reactory/server-modules/reactory-core/services/ReactoryAuditService', () => ({
  ReactoryAuditService: jest.fn().mockImplementation(() => ({ log: jest.fn(), record: jest.fn() })),
}));

jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const inMemoryHarness = (): ScheduleHarness => {
  let model: InMemoryWorkflowScheduleModel = createInMemoryWorkflowScheduleModel();
  const lockModel = createInMemorySchedulerLockModel();
  return {
    get scheduleModel() {
      return model;
    },
    lockModel,
    reset: async () => {
      model = createInMemoryWorkflowScheduleModel();
    },
    raw: async (scheduleId) => model.all().find((doc) => String(doc._id) === documentIdOf(scheduleId)) || null,
    hardDelete: async (scheduleId) => {
      await model.deleteOne({ _id: documentIdOf(scheduleId) });
    },
  } as ScheduleHarness;
};

// `getHarness` runs before every test, so each test gets empty models.
describeScheduleStore('MongoScheduleStore (in-memory model)', inMemoryHarness);
describeSchedulerWithStores('WorkflowScheduler with file and database stores (in-memory model)', inMemoryHarness);

describe('schedule store helpers', () => {
  it('builds and parses database schedule ids', () => {
    const id = databaseScheduleId('64B000000000000000000001');
    expect(id).toBe('db:64b000000000000000000001');
    expect(isDatabaseScheduleId(id)).toBe(true);
    expect(isDatabaseScheduleId('nightly-cleanup')).toBe(false);
    expect(isDatabaseScheduleId(undefined)).toBe(false);
    expect(documentIdOf(id)).toBe('64b000000000000000000001');
    expect(documentIdOf('db:xyz')).toBeNull();
    expect(documentIdOf('nightly-cleanup')).toBeNull();
  });

  it('reads the sync interval from REACTORY_SCHEDULE_SYNC_INTERVAL_MS', () => {
    expect(scheduleSyncIntervalMs({})).toBe(DEFAULT_SCHEDULE_SYNC_INTERVAL_MS);
    expect(DEFAULT_SCHEDULE_SYNC_INTERVAL_MS).toBe(30_000);
    expect(scheduleSyncIntervalMs({ REACTORY_SCHEDULE_SYNC_INTERVAL_MS: '5000' })).toBe(5000);
    expect(scheduleSyncIntervalMs({ REACTORY_SCHEDULE_SYNC_INTERVAL_MS: '0' })).toBe(0);
    expect(scheduleSyncIntervalMs({ REACTORY_SCHEDULE_SYNC_INTERVAL_MS: '-1' })).toBe(DEFAULT_SCHEDULE_SYNC_INTERVAL_MS);
    expect(scheduleSyncIntervalMs({ REACTORY_SCHEDULE_SYNC_INTERVAL_MS: 'soon' })).toBe(DEFAULT_SCHEDULE_SYNC_INTERVAL_MS);
    expect(scheduleSyncIntervalMs({ REACTORY_SCHEDULE_SYNC_INTERVAL_MS: ' ' })).toBe(DEFAULT_SCHEDULE_SYNC_INTERVAL_MS);
  });

  it('fires a schedule without an owner without checking anything (owned schedules: firingChecks.test.ts)', async () => {
    const untouchable = () => { throw new Error('not consulted for a schedule without an owner'); };
    const dependencies = { findWorkflow: untouchable, mayExecute: untouchable, loadOwner: untouchable, countActiveRuns: untouchable } as any;
    for (const source of ['database', 'file'] as const) {
      await expect(
        checkScheduleMayFire({
          scheduleId: source === 'database' ? 'db:64b000000000000000000001' : 'nightly',
          source,
          ownerId: null,
          clientId: null,
          clientKey: null,
          workflow: {},
          slot: new Date(),
        }, dependencies),
      ).resolves.toEqual({ allow: true });
    }
  });

  it('uses the WorkflowSchedule model when none is injected', () => {
    expect((new MongoScheduleStore() as any).model).toBe(WorkflowSchedule);
  });

  it('fails fast, without waiting on the command buffer, when the connection is closed', async () => {
    // The default model's connection is not open in the unit pass.
    const store = new MongoScheduleStore();
    await expect(store.loadAll()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('database sync timer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('passes every interval, keeps going after a failed pass, and stops with the scheduler', async () => {
    const files = new (require('./support/fakes').FakeFileScheduleStore)();
    const databaseStore = {
      source: 'database' as const,
      owns: (id: string) => isDatabaseScheduleId(id),
      loadAll: jest.fn().mockResolvedValue([]),
      changedSince: jest.fn()
        .mockRejectedValueOnce(new Error('not connected'))
        .mockResolvedValue({ schedules: [], watermark: null }),
      get: jest.fn(),
      disable: jest.fn(),
      updateConfig: jest.fn(),
      remove: jest.fn(),
      recordRunStarted: jest.fn(),
      recordRunFinished: jest.fn(),
    };
    const scheduler = new WorkflowScheduler(createFakeRunner() as any, {
      fileStore: files,
      databaseStore,
      lockModel: createInMemorySchedulerLockModel(),
      syncIntervalMs: 1000,
    });
    await scheduler.initialize();
    expect(databaseStore.loadAll).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(databaseStore.changedSince).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(databaseStore.changedSince).toHaveBeenCalledTimes(2);

    await scheduler.stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(databaseStore.changedSince).toHaveBeenCalledTimes(2);
  });
});
