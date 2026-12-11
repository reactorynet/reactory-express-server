/**
 * Behaviour of the schedule store and of the scheduler running file and
 * database schedules, written once and run twice: against the in-memory models
 * (`ScheduleStore.test.ts`, unit pass) and against a real MongoDB
 * (`ScheduleStore.mongo.test.ts`, integration pass).
 *
 * The test file must mock `node-cron` with `fakeCron` (see `fakes.ts`) and stub
 * `ReactoryAuditService`, which the scheduler constructs.
 */
import mongoose from 'mongoose';
import { WorkflowScheduler, IScheduleConfig, ISchedulerLockModel } from '../../Scheduler';
import { MongoScheduleStore, WorkflowScheduleInput } from '../../MongoScheduleStore';
import { ScheduleStoreError, databaseScheduleId, IDatabaseScheduleStore } from '../../ScheduleStore';
import type { ScheduleFiringCheck } from '../../firingChecks';
import { FakeFileScheduleStore, createClock, createFakeRunner, isLive } from './fakes';

export interface ScheduleHarness {
  /** The `WorkflowSchedule` model the store under test should use. */
  scheduleModel: any;
  /** The slot lock model, shared by every scheduler in a scenario. */
  lockModel: ISchedulerLockModel;
  /** Empty the schedule collection. Called before each test. */
  reset(): Promise<void>;
  /** The raw document, for assertions. */
  raw(scheduleId: string): Promise<Record<string, any> | null>;
  /** Delete a document behind the store's back. */
  hardDelete(scheduleId: string): Promise<void>;
}

const hex = () => new mongoose.Types.ObjectId().toHexString();

const expectStoreError = async (promise: Promise<unknown>, code: string) => {
  await expect(promise).rejects.toBeInstanceOf(ScheduleStoreError);
  await expect(promise).rejects.toMatchObject({ code });
};

const fileSchedule = (id: string, overrides: Partial<IScheduleConfig> = {}): IScheduleConfig => ({
  id,
  name: `File schedule ${id}`,
  workflow: { id: 'core.Cleanup@1.0.0', version: '1.0.0', nameSpace: 'core', name: 'Cleanup' },
  schedule: { cron: '0 * * * *', timezone: 'UTC', enabled: true },
  properties: { from: 'file' },
  ...overrides,
});

export function describeScheduleStore(title: string, getHarness: () => ScheduleHarness) {
  describe(title, () => {
    let harness: ScheduleHarness;
    let clock: ReturnType<typeof createClock>;
    let store: MongoScheduleStore;
    const owner = hex();
    const client = hex();

    const input = (overrides: Partial<WorkflowScheduleInput> = {}): WorkflowScheduleInput => ({
      name: 'Nightly report',
      workflow: { nameSpace: 'user-' + owner, name: 'Report' },
      schedule: { cron: '0 2 * * *', timezone: 'Europe/Berlin' },
      properties: { recipients: ['a@example.test'] },
      ownerId: owner,
      clientId: client,
      clientKey: 'test-client',
      secretRefs: ['smtp.password', 'smtp.password', ' api.token '],
      ...overrides,
    });

    beforeEach(async () => {
      harness = getHarness();
      await harness.reset();
      clock = createClock();
      store = new MongoScheduleStore({ model: harness.scheduleModel, now: clock.now });
    });

    it('creates a schedule with a database id, revision 1 and zero counters', async () => {
      const created = await store.create(input());
      expect(created.source).toBe('database');
      expect(created.config.id).toMatch(/^db:[0-9a-f]{24}$/);
      expect(created.config.workflow).toEqual({ id: `user-${owner}.Report`, nameSpace: `user-${owner}`, name: 'Report' });
      expect(created.config.schedule).toEqual({ cron: '0 2 * * *', timezone: 'Europe/Berlin', enabled: true });
      expect(created.config.properties).toEqual({ recipients: ['a@example.test'] });
      expect(created.config.runAs).toBeUndefined();
      expect(created.ownerId).toBe(owner);
      expect(created.clientId).toBe(client);
      expect(created.clientKey).toBe('test-client');
      expect(created.secretRefs).toEqual(['smtp.password', 'api.token']);
      expect(created.revision).toBe(1);
      expect(created.updatedAt).toEqual(clock.now());
      expect(created.counters).toEqual({
        lastRunAt: null, lastInstanceId: null, runCount: 0, errorCount: 0, lastError: null,
      });
      const raw = await harness.raw(created.config.id);
      expect(raw).toMatchObject({ runCount: 0, errorCount: 0, revision: 1, deletedAt: null, disabledReason: null });
    });

    it('records a pinned version in the workflow id', async () => {
      const created = await store.create(input({ workflow: { nameSpace: 'core', name: 'Report', version: '1.2.0' } }));
      expect(created.config.workflow).toEqual({ id: 'core.Report@1.2.0', nameSpace: 'core', name: 'Report', version: '1.2.0' });
    });

    it('refuses an invalid cron expression, a UTC offset and a missing name', async () => {
      await expectStoreError(store.create(input({ schedule: { cron: 'not a cron' } })), 'INVALID_SCHEDULE');
      await expectStoreError(store.create(input({ schedule: { cron: '0 2 * * *', timezone: 'UTC+2' } })), 'INVALID_SCHEDULE');
      await expectStoreError(store.create(input({ name: '' })), 'INVALID_SCHEDULE');
      await expectStoreError(store.create(input({ workflow: { nameSpace: 'core', name: '' } })), 'INVALID_SCHEDULE');
      await expectStoreError(store.create(input({ clientId: 'nope' })), 'INVALID_SCHEDULE');
      expect(await store.loadAll()).toEqual([]);
    });

    it('refuses runAs on an owned schedule, and allows it on an unowned one', async () => {
      await expectStoreError(store.create(input({ runAs: { email: 'other@example.test' } })), 'INVALID_SCHEDULE');
      const created = await store.create(input({ ownerId: null, runAs: { email: 'ops@example.test' } }));
      expect(created.ownerId).toBeNull();
      expect(created.config.runAs).toEqual({ email: 'ops@example.test', partnerKey: undefined });
      const changed = await store.update(created.config.id, { runAs: { email: 'ops2@example.test', partnerKey: 'ops' } });
      expect(changed.config.runAs).toEqual({ email: 'ops2@example.test', partnerKey: 'ops' });
      const owned = await store.create(input());
      await expectStoreError(store.update(owned.config.id, { runAs: { email: 'other@example.test' } }), 'INVALID_SCHEDULE');
    });

    it('changes the configuration with a new revision and keeps owner and client', async () => {
      const created = await store.create(input());
      clock.advance(1000);
      const updated = await store.update(created.config.id, {
        name: 'Renamed',
        schedule: { cron: '30 3 * * *' },
        ownerId: hex(),
        clientId: hex(),
      } as any);
      expect(updated.config.name).toBe('Renamed');
      expect(updated.config.schedule).toEqual({ cron: '30 3 * * *', timezone: 'Europe/Berlin', enabled: true });
      expect(updated.revision).toBe(2);
      expect(updated.updatedAt).toEqual(clock.now());
      expect(updated.ownerId).toBe(owner);
      expect(updated.clientId).toBe(client);
      expect(updated.config.properties).toEqual({ recipients: ['a@example.test'] });
    });

    it('lets two concurrent changes both land', async () => {
      const created = await store.create(input());
      await Promise.all([
        store.update(created.config.id, { name: 'Both' }),
        store.update(created.config.id, { description: 'changed' }),
      ]);
      const after = await store.get(created.config.id);
      expect(after?.config.name).toBe('Both');
      expect(after?.config.description).toBe('changed');
      expect(after?.revision).toBe(3);
    });

    it('disables with a reason, and enabling again clears it', async () => {
      const created = await store.create(input());
      const disabled = await store.disable(created.config.id, 'Owner may no longer run the workflow');
      expect(disabled?.config.schedule.enabled).toBe(false);
      expect(disabled?.disabledReason).toBe('Owner may no longer run the workflow');
      expect(disabled?.revision).toBe(2);
      const enabled = await store.setEnabled(created.config.id, true);
      expect(enabled.config.schedule.enabled).toBe(true);
      expect(enabled.disabledReason).toBeNull();
      await expectStoreError(store.disable(created.config.id, '  '), 'INVALID_SCHEDULE');
      expect(await store.disable(databaseScheduleId(hex()), 'gone')).toBeNull();
    });

    it('removes with a soft delete that the change feed still reports', async () => {
      const kept = await store.create(input({ name: 'Kept' }));
      const removed = await store.create(input({ name: 'Removed' }));
      const before = clock.now();
      clock.advance(1000);
      await store.remove(removed.config.id);
      expect((await store.loadAll()).map((s) => s.config.id)).toEqual([kept.config.id]);
      const gone = await store.get(removed.config.id);
      expect(gone?.deletedAt).toEqual(clock.now());
      const changes = await store.changedSince(before);
      expect(changes.schedules.map((s) => s.config.id)).toEqual([removed.config.id]);
      expect(changes.schedules[0].deletedAt).toEqual(clock.now());
      expect(changes.watermark).toEqual(clock.now());
      await expectStoreError(store.update(removed.config.id, { name: 'Back' }), 'NOT_FOUND');
      await expectStoreError(store.remove(removed.config.id), 'NOT_FOUND');
    });

    it('reports only changes after the given time, oldest first', async () => {
      const first = await store.create(input({ name: 'First' }));
      clock.advance(1000);
      const mark = clock.now();
      clock.advance(1000);
      const second = await store.create(input({ name: 'Second' }));
      clock.advance(1000);
      await store.update(first.config.id, { description: 'touched' });
      const changes = await store.changedSince(mark);
      expect(changes.schedules.map((s) => s.config.name)).toEqual(['Second', 'First']);
      expect(changes.watermark).toEqual(clock.now());
      expect((await store.changedSince(null)).schedules).toHaveLength(2);
      expect((await store.changedSince(clock.now())).schedules).toEqual([]);
      expect(second.config.id).not.toBe(first.config.id);
    });

    it('persists counters without a new revision or change time', async () => {
      const created = await store.create(input());
      const ranAt = new Date('2026-12-01T09:00:00.000Z');
      const counters = await store.recordRunStarted(created.config.id, ranAt);
      expect(counters).toMatchObject({ runCount: 1, errorCount: 0, lastRunAt: ranAt });
      await store.recordRunFinished(created.config.id, { at: ranAt, instanceId: 'instance-a' });
      await store.recordRunStarted(created.config.id, ranAt);
      await store.recordRunFinished(created.config.id, { at: ranAt, error: 'Workflow core.Report is not registered' });
      const after = await store.get(created.config.id);
      expect(after?.counters).toEqual({
        lastRunAt: ranAt,
        lastInstanceId: 'instance-a',
        runCount: 2,
        errorCount: 1,
        lastError: { message: 'Workflow core.Report is not registered', at: ranAt },
      });
      expect(after?.revision).toBe(1);
      expect(after?.updatedAt).toEqual(created.updatedAt);
      expect((await store.changedSince(created.updatedAt as Date)).schedules).toEqual([]);
      await expectStoreError(store.recordRunStarted(databaseScheduleId(hex()), ranAt), 'NOT_FOUND');
    });

    it('lists an owner\'s schedules', async () => {
      const mine = await store.create(input());
      await store.create(input({ ownerId: hex() }));
      const removed = await store.create(input());
      await store.remove(removed.config.id);
      expect((await store.listByOwner(owner)).map((s) => s.config.id)).toEqual([mine.config.id]);
      expect(await store.listByOwner(owner, { includeDeleted: true })).toHaveLength(2);
      await expectStoreError(store.listByOwner('nope'), 'INVALID_ID');
    });

    it('rejects ids that are not database schedule ids', async () => {
      await expectStoreError(store.get('nightly-cleanup'), 'INVALID_ID');
      await expectStoreError(store.get('db:not-hex'), 'INVALID_ID');
      expect(await store.get(databaseScheduleId(hex()))).toBeNull();
      expect(store.owns('db:abc')).toBe(true);
      expect(store.owns('nightly-cleanup')).toBe(false);
    });
  });
}

export function describeSchedulerWithStores(title: string, getHarness: () => ScheduleHarness) {
  describe(title, () => {
    let harness: ScheduleHarness;
    let clock: ReturnType<typeof createClock>;
    let runner: ReturnType<typeof createFakeRunner>;
    let files: FakeFileScheduleStore;
    let schedulers: WorkflowScheduler[];
    const owner = hex();
    const client = hex();
    const nameSpace = `user-${owner}`;

    const storeFor = () => new MongoScheduleStore({ model: harness.scheduleModel, now: clock.now });

    /** The disable notices schedulers sent (the owner notification and audit are in firingChecks.test.ts). */
    let disabledNotices: jest.Mock;

    // These scenarios are about the scheduler and the stores, so their firing
    // check allows everything unless a scenario gives its own; the owner,
    // membership, permission and limit checks have their own suite.
    const makeScheduler = (
      options: { databaseStore?: IDatabaseScheduleStore | null; firingCheck?: ScheduleFiringCheck; podId?: string } = {},
    ) => {
      const scheduler = new WorkflowScheduler(runner as any, {
        fileStore: files,
        databaseStore: options.databaseStore === undefined ? storeFor() : options.databaseStore,
        lockModel: harness.lockModel,
        firingCheck: options.firingCheck || (async () => ({ allow: true as const })),
        onScheduleDisabled: disabledNotices,
        syncIntervalMs: 0,
        now: clock.now,
        podId: options.podId || `pod-${schedulers.length + 1}`,
      });
      schedulers.push(scheduler);
      return scheduler;
    };

    const ownedInput = (overrides: Partial<WorkflowScheduleInput> = {}): WorkflowScheduleInput => ({
      name: 'Owned',
      workflow: { nameSpace, name: 'Report' },
      schedule: { cron: '*/5 * * * *' },
      properties: { mode: 'owned' },
      ownerId: owner,
      clientId: client,
      clientKey: 'test-client',
      ...overrides,
    });

    /** Fire a schedule's cron task as a tick would. Fails if it has no live task. */
    const fire = async (scheduler: WorkflowScheduler, scheduleId: string) => {
      const task = scheduler.getSchedule(scheduleId)?.task;
      expect(isLive(task)).toBe(true);
      await task.fire();
    };

    /** Each schedule's task object, to show which ones a change touched. */
    const tasksOf = (scheduler: WorkflowScheduler) =>
      new Map([...scheduler.getSchedules()].map(([id, scheduled]) => [id, scheduled.task]));

    beforeEach(async () => {
      harness = getHarness();
      await harness.reset();
      clock = createClock();
      disabledNotices = jest.fn(async () => undefined);
      runner = createFakeRunner([
        { nameSpace, name: 'Report', version: '1.0.0' },
        { nameSpace, name: 'Report', version: '1.10.0' },
        { nameSpace, name: 'Report', version: '1.2.0' },
        { nameSpace: 'core', name: 'Cleanup', version: '1.0.0' },
      ]);
      files = new FakeFileScheduleStore();
      files.save(fileSchedule('file-a'));
      files.save(fileSchedule('file-b', { schedule: { cron: '15 * * * *', enabled: true } }));
      schedulers = [];
    });

    afterEach(async () => {
      for (const scheduler of schedulers) {
        await scheduler.stop();
      }
    });

    it('runs file and database schedules side by side, told apart by source and id', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const scheduler = makeScheduler();
      await scheduler.initialize();

      expect([...scheduler.getSchedules().keys()].sort()).toEqual([owned.config.id, 'file-a', 'file-b'].sort());
      expect(scheduler.getSchedule('file-a')?.source).toBe('file');
      expect(scheduler.getSchedule(owned.config.id)?.source).toBe('database');
      expect(scheduler.getSchedule(owned.config.id)?.ownerId).toBe(owner);
      for (const id of ['file-a', 'file-b', owned.config.id]) {
        expect(isLive(scheduler.getSchedule(id)?.task)).toBe(true);
      }
      expect(scheduler.getStats()).toMatchObject({ totalSchedules: 3, activeSchedules: 3 });
    });

    it('adds, changes, disables and removes a database schedule without touching any other', async () => {
      const store = storeFor();
      const other = await store.create(ownedInput({ name: 'Other' }));
      const scheduler = makeScheduler();
      await scheduler.initialize();
      const before = tasksOf(scheduler);

      // Add
      const added = await store.create(ownedInput({ name: 'Added' }));
      await scheduler.refreshDatabaseSchedule(added.config.id);
      expect(isLive(scheduler.getSchedule(added.config.id)?.task)).toBe(true);
      for (const [id, task] of before) {
        expect(scheduler.getSchedule(id)?.task).toBe(task);
        expect(isLive(task)).toBe(true);
      }

      // Change
      const addedTask = scheduler.getSchedule(added.config.id)?.task;
      await store.update(added.config.id, { schedule: { cron: '0 6 * * *' } });
      await scheduler.refreshDatabaseSchedule(added.config.id);
      const changed = scheduler.getSchedule(added.config.id);
      expect(changed?.config.schedule.cron).toBe('0 6 * * *');
      expect(changed?.revision).toBe(2);
      expect(changed?.task).not.toBe(addedTask);
      expect(isLive(changed?.task)).toBe(true);
      expect(addedTask.destroyed).toBe(true);
      for (const [id, task] of before) {
        expect(scheduler.getSchedule(id)?.task).toBe(task);
        expect(isLive(task)).toBe(true);
      }

      // Disable
      await store.setEnabled(added.config.id, false);
      await scheduler.refreshDatabaseSchedule(added.config.id);
      expect(scheduler.getSchedule(added.config.id)?.config.schedule.enabled).toBe(false);
      expect(scheduler.getSchedule(added.config.id)?.task).toBeNull();
      for (const [id, task] of before) {
        expect(scheduler.getSchedule(id)?.task).toBe(task);
        expect(isLive(task)).toBe(true);
      }

      // Remove
      await store.remove(added.config.id);
      expect(await scheduler.refreshDatabaseSchedule(added.config.id)).toBeUndefined();
      expect(scheduler.getSchedule(added.config.id)).toBeUndefined();
      for (const [id, task] of before) {
        expect(scheduler.getSchedule(id)?.task).toBe(task);
        expect(isLive(task)).toBe(true);
      }
      expect(scheduler.getSchedule(other.config.id)).toBeDefined();
    });

    it('routes the scheduler\'s own update and remove to the database store', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const scheduler = makeScheduler();
      await scheduler.initialize();
      const fileTask = scheduler.getSchedule('file-a')?.task;

      const updated = await scheduler.updateScheduleConfig(owned.config.id, { name: 'Via scheduler', schedule: { cron: '0 7 * * *' } });
      expect(updated.config.name).toBe('Via scheduler');
      expect((await harness.raw(owned.config.id))?.schedule.cron).toBe('0 7 * * *');
      await expect(
        scheduler.updateScheduleConfig(owned.config.id, { runAs: { email: 'other@example.test' } }),
      ).rejects.toMatchObject({ code: 'INVALID_SCHEDULE' });

      await scheduler.removeSchedule(owned.config.id);
      expect(scheduler.getSchedule(owned.config.id)).toBeUndefined();
      expect((await harness.raw(owned.config.id))?.deletedAt).toBeInstanceOf(Date);
      expect(files.files.has(owned.config.id)).toBe(false);
      expect(scheduler.getSchedule('file-a')?.task).toBe(fileTask);

      await expect(scheduler.createSchedule(fileSchedule('db:0123456789abcdef01234567'))).rejects.toThrow(/reserved/);
    });

    it('keeps database schedules running through a full reload of the file schedules', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const scheduler = makeScheduler();
      await scheduler.initialize();
      const ownedTask = scheduler.getSchedule(owned.config.id)?.task;
      const fileTask = scheduler.getSchedule('file-a')?.task;

      files.delete('file-b');
      files.save(fileSchedule('file-c'));
      files.save(fileSchedule('db:0123456789abcdef01234567'));
      await scheduler.reloadSchedules();

      expect([...scheduler.getSchedules().keys()].sort()).toEqual([owned.config.id, 'file-a', 'file-c'].sort());
      expect(scheduler.getSchedule(owned.config.id)?.task).toBe(ownedTask);
      expect(isLive(ownedTask)).toBe(true);
      // File schedules are all reloaded, as before.
      expect(fileTask.destroyed).toBe(true);
      expect(isLive(scheduler.getSchedule('file-a')?.task)).toBe(true);
    });

    it('starts an owned schedule\'s run as its owner, in its client, with the schedule as origin', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const pinned = await store.create(ownedInput({ name: 'Pinned', workflow: { nameSpace, name: 'Report', version: '1.2.0' } }));
      const scheduler = makeScheduler();
      await scheduler.initialize();
      const previous = process.env.SYSTEM_USER_EMAIL;
      process.env.SYSTEM_USER_EMAIL = 'system@example.test';
      try {
        await fire(scheduler, owned.config.id);
        clock.advance(60_000);
        await fire(scheduler, pinned.config.id);
      } finally {
        if (previous === undefined) delete process.env.SYSTEM_USER_EMAIL;
        else process.env.SYSTEM_USER_EMAIL = previous;
      }

      expect(runner.startWorkflow).toHaveBeenCalledTimes(2);
      const [workflowId, version, data, context, identity, origin] = runner.startWorkflow.mock.calls[0];
      expect(workflowId).toBe(`${nameSpace}.Report@1.10.0`);
      expect(version).toBe('1.10.0');
      expect(data).toMatchObject({ mode: 'owned', scheduleId: owned.config.id, runCount: 1, nameSpace });
      expect(context).toBeUndefined();
      expect(identity).toEqual({ userId: owner, partnerKey: 'test-client' });
      expect(origin).toEqual({ kind: 'schedule', scheduleId: owned.config.id });

      const pinnedCall = runner.startWorkflow.mock.calls[1];
      expect(pinnedCall[0]).toBe(`${nameSpace}.Report@1.2.0`);
      expect(pinnedCall[1]).toBe('1.2.0');
      expect(pinnedCall[4]).toEqual({ userId: owner, partnerKey: 'test-client' });
      expect(pinnedCall[5]).toEqual({ kind: 'schedule', scheduleId: pinned.config.id });

      expect((await harness.raw(owned.config.id))?.lastInstanceId).toBe('instance-1');
    });

    it('starts a file schedule as before, now stating the schedule as origin', async () => {
      files.save(fileSchedule('file-a', { runAs: { email: 'ops@example.test', partnerKey: 'ops-client' } }));
      const scheduler = makeScheduler();
      await scheduler.initialize();
      await fire(scheduler, 'file-a');
      expect(runner.startWorkflow).toHaveBeenCalledWith(
        'core.Cleanup@1.0.0',
        '1.0.0',
        expect.objectContaining({ from: 'file', scheduleId: 'file-a', runCount: 1, nameSpace: 'core' }),
        undefined,
        { userEmail: 'ops@example.test', partnerKey: 'ops-client' },
        { kind: 'schedule', scheduleId: 'file-a' },
      );
      expect(runner.getWorkflowByName).not.toHaveBeenCalled();
      expect(scheduler.getSchedule('file-a')?.runCount).toBe(1);
    });

    it('records a failed start in the persisted counters', async () => {
      const store = storeFor();
      const missing = await store.create(ownedInput({ workflow: { nameSpace, name: 'Missing' } }));
      const scheduler = makeScheduler();
      await scheduler.initialize();
      await fire(scheduler, missing.config.id);
      expect(runner.startWorkflow).not.toHaveBeenCalled();
      const raw = await harness.raw(missing.config.id);
      expect(raw).toMatchObject({ runCount: 1, errorCount: 1 });
      expect(raw?.lastError?.message).toMatch(/not registered/);
      expect(scheduler.getSchedule(missing.config.id)?.errorCount).toBe(1);
    });

    it('keeps counters across a scheduler restart', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const first = makeScheduler();
      await first.initialize();
      await fire(first, owned.config.id);
      clock.advance(5 * 60_000);
      await fire(first, owned.config.id);
      await first.stop();

      const second = makeScheduler();
      await second.initialize();
      const reloaded = second.getSchedule(owned.config.id);
      expect(reloaded?.runCount).toBe(2);
      expect(reloaded?.lastRun).toEqual(clock.now());
      expect(reloaded?.lastInstanceId).toBe('instance-2');

      clock.advance(5 * 60_000);
      await fire(second, owned.config.id);
      expect(second.getSchedule(owned.config.id)?.runCount).toBe(3);
      expect(runner.startWorkflow.mock.calls[2][2]).toMatchObject({ runCount: 3 });
      expect((await harness.raw(owned.config.id))?.runCount).toBe(3);
    });

    it('lets a second scheduler pick up schedules created, changed and removed through the first', async () => {
      const a = makeScheduler();
      const b = makeScheduler();
      await a.initialize();
      await b.initialize();
      const storeA = storeFor();

      clock.advance(1000);
      const created = await storeA.create(ownedInput());
      await a.refreshDatabaseSchedule(created.config.id);
      expect(b.getSchedule(created.config.id)).toBeUndefined();

      const pass = await b.syncDatabaseSchedules();
      expect(pass).toMatchObject({ full: false, added: [created.config.id] });
      expect(isLive(b.getSchedule(created.config.id)?.task)).toBe(true);

      clock.advance(1000);
      await storeA.update(created.config.id, { schedule: { cron: '0 9 * * *' } });
      expect(await b.syncDatabaseSchedules()).toMatchObject({ updated: [created.config.id] });
      expect(b.getSchedule(created.config.id)?.config.schedule.cron).toBe('0 9 * * *');

      // Nothing changed: re-reading the overlap window restarts nothing.
      const taskBefore = b.getSchedule(created.config.id)?.task;
      expect(await b.syncDatabaseSchedules()).toMatchObject({ added: [], updated: [], removed: [] });
      expect(b.getSchedule(created.config.id)?.task).toBe(taskBefore);

      clock.advance(1000);
      await storeA.remove(created.config.id);
      expect(await b.syncDatabaseSchedules()).toMatchObject({ removed: [created.config.id] });
      expect(b.getSchedule(created.config.id)).toBeUndefined();
      expect(isLive(b.getSchedule('file-a')?.task)).toBe(true);
    });

    it('drops a schedule removed behind the store\'s back at the next full pass', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const scheduler = makeScheduler();
      await scheduler.initialize();
      await harness.hardDelete(owned.config.id);
      expect(await scheduler.syncDatabaseSchedules({ full: true })).toMatchObject({ full: true, removed: [owned.config.id] });
      expect(scheduler.getSchedule(owned.config.id)).toBeUndefined();
      expect(scheduler.getSchedule('file-a')).toBeDefined();
    });

    it('runs a time slot on only one of two schedulers', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const a = makeScheduler();
      const b = makeScheduler();
      await a.initialize();
      await b.initialize();

      await Promise.all([fire(a, owned.config.id), fire(b, owned.config.id), fire(a, 'file-a'), fire(b, 'file-a')]);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(2);
      expect((await harness.raw(owned.config.id))?.runCount).toBe(1);

      clock.advance(60_000);
      await Promise.all([fire(b, owned.config.id), fire(a, owned.config.id)]);
      expect(runner.startWorkflow).toHaveBeenCalledTimes(3);
      expect((await harness.raw(owned.config.id))?.runCount).toBe(2);
    });

    it('disables a database schedule the firing check refuses, and runs nothing', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      const check = jest.fn(async () => ({ allow: false as const, reason: 'Owner left the client', disable: true }));
      const scheduler = makeScheduler({ firingCheck: check });
      await scheduler.initialize();
      const fileTask = scheduler.getSchedule('file-a')?.task;

      await fire(scheduler, owned.config.id);
      expect(check).toHaveBeenCalledWith(expect.objectContaining({
        scheduleId: owned.config.id, source: 'database', ownerId: owner, clientKey: 'test-client',
      }));
      expect(runner.startWorkflow).not.toHaveBeenCalled();
      const raw = await harness.raw(owned.config.id);
      expect(raw).toMatchObject({ disabledReason: 'Owner left the client', runCount: 0 });
      expect(raw?.schedule.enabled).toBe(false);
      const held = scheduler.getSchedule(owned.config.id);
      expect(held?.task).toBeNull();
      expect(held?.disabledReason).toBe('Owner left the client');
      await expect(scheduler.startSchedule(owned.config.id)).rejects.toThrow(/disabled by the system/);
      // The owner is told, once, with the reason and nothing from the properties.
      expect(disabledNotices).toHaveBeenCalledTimes(1);
      expect(disabledNotices).toHaveBeenCalledWith({
        scheduleId: owned.config.id,
        scheduleName: 'Owned',
        ownerId: owner,
        clientId: client,
        clientKey: 'test-client',
        workflowId: `${nameSpace}.Report`,
        reason: 'Owner left the client',
        at: clock.now(),
      });

      // A refused file schedule is skipped, not disabled, and nobody is notified.
      await fire(scheduler, 'file-a');
      expect(runner.startWorkflow).not.toHaveBeenCalled();
      expect(disabledNotices).toHaveBeenCalledTimes(1);
      expect(scheduler.getSchedule('file-a')?.task).toBe(fileTask);
      expect(isLive(fileTask)).toBe(true);
    });

    it('keeps file schedules and loaded database schedules running when the database cannot be reached', async () => {
      const store = storeFor();
      const owned = await store.create(ownedInput());
      let reachable = false;
      const flaky: IDatabaseScheduleStore = new Proxy(store, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== 'function' || property === 'owns') return value;
          return (...args: unknown[]) => {
            if (!reachable) return Promise.reject(new ScheduleStoreError('UNAVAILABLE', 'not connected'));
            return value.apply(target, args);
          };
        },
      });
      const scheduler = makeScheduler({ databaseStore: flaky });
      await scheduler.initialize();
      expect(scheduler.isInitialized()).toBe(true);
      expect(scheduler.getSchedule('file-a')).toBeDefined();
      expect(scheduler.getSchedule(owned.config.id)).toBeUndefined();

      reachable = true;
      expect(await scheduler.syncDatabaseSchedules()).toMatchObject({ full: true, added: [owned.config.id] });
      const task = scheduler.getSchedule(owned.config.id)?.task;

      reachable = false;
      await expect(scheduler.syncDatabaseSchedules()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      expect(scheduler.getSchedule(owned.config.id)?.task).toBe(task);
      expect(isLive(task)).toBe(true);
    });

    it('runs without database schedules when the database store is turned off', async () => {
      const scheduler = makeScheduler({ databaseStore: null });
      await scheduler.initialize();
      expect([...scheduler.getSchedules().keys()].sort()).toEqual(['file-a', 'file-b']);
      expect(await scheduler.syncDatabaseSchedules()).toEqual({ full: false, added: [], updated: [], removed: [] });
      await expect(scheduler.refreshDatabaseSchedule(databaseScheduleId(hex()))).rejects.toThrow(/turned off/);
    });
  });
}
