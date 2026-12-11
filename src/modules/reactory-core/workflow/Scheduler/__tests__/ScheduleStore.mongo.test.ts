/**
 * WP-40: the schedule store and the scheduler against a real MongoDB.
 *
 * The same scenarios as `ScheduleStore.test.ts`, run on a live database. This
 * is where the slot lock's unique index and the store's queries are enforced
 * by MongoDB itself, and where the in-memory models used by the unit pass are
 * shown to agree with MongoDB.
 *
 * Needs a live MongoDB, so it is listed in `test/integrationSuites.js` and runs
 * from `jest.integration.config.ts`, never in the unit pass. It connects to a
 * database created for the run (`reactory-schedule-store-<random>`) on the
 * server named by `WORKFLOW_SCHEDULE_STORE_MONGO_URI`, or else `MONGOOSE`,
 * never to the database the URI names, and drops it at the end.
 *
 * Run:
 *   WORKFLOW_SCHEDULE_STORE_MONGO_URI=mongodb://127.0.0.1:27017/ \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "workflow/Scheduler/__tests__/ScheduleStore.mongo"
 */
import mongoose from 'mongoose';
import WorkflowSchedule, { IWorkflowScheduleDocument } from '../../../models/WorkflowSchedule';
import { SchedulerLockModel, ISchedulerLock } from '../SchedulerLock.model';
import { documentIdOf } from '../ScheduleStore';
import { describeScheduleStore, describeSchedulerWithStores, ScheduleHarness } from './support/scheduleScenarios';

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

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let scheduleModel: mongoose.Model<IWorkflowScheduleDocument>;
let lockModel: mongoose.Model<ISchedulerLock>;

function runUri(): string {
  const base = process.env.WORKFLOW_SCHEDULE_STORE_MONGO_URI || process.env.MONGOOSE;
  if (!base) throw new Error('Set WORKFLOW_SCHEDULE_STORE_MONGO_URI (or MONGOOSE) to a MongoDB server this suite may write to.');
  const url = new URL(base);
  url.pathname = `/reactory-schedule-store-${Math.random().toString(36).slice(2, 10)}`;
  return url.toString();
}

beforeAll(async () => {
  connection = await mongoose.createConnection(runUri(), { serverSelectionTimeoutMS: 10_000 }).asPromise();
  scheduleModel = connection.model<IWorkflowScheduleDocument>(
    'WorkflowSchedule',
    WorkflowSchedule.schema,
    WorkflowSchedule.collection.collectionName,
  );
  lockModel = connection.model<ISchedulerLock>(
    'SchedulerLock',
    SchedulerLockModel.schema,
    SchedulerLockModel.collection.collectionName,
  );
  await scheduleModel.createIndexes();
  await lockModel.createIndexes();
});

afterAll(async () => {
  if (connection) {
    await connection.dropDatabase();
    await connection.close();
  }
});

const harness = (): ScheduleHarness => ({
  scheduleModel,
  lockModel,
  reset: async () => {
    await scheduleModel.deleteMany({});
    await lockModel.deleteMany({});
  },
  raw: async (scheduleId) => scheduleModel.findOne({ _id: documentIdOf(scheduleId) }).lean(),
  hardDelete: async (scheduleId) => {
    await scheduleModel.deleteOne({ _id: documentIdOf(scheduleId) });
  },
});

describeScheduleStore('MongoScheduleStore (MongoDB)', harness);
describeSchedulerWithStores('WorkflowScheduler with file and database stores (MongoDB)', harness);

describe('reactory_workflow_schedules on MongoDB', () => {
  it('has the indexes the sync pass and owner listings use', async () => {
    const indexes = await scheduleModel.collection.indexes();
    const keys = indexes.map((index) => JSON.stringify(index.key));
    expect(keys).toEqual(expect.arrayContaining([
      JSON.stringify({ updatedAt: 1 }),
      JSON.stringify({ ownerId: 1, deletedAt: 1 }),
      JSON.stringify({ clientId: 1, deletedAt: 1 }),
      JSON.stringify({ 'workflow.nameSpace': 1, 'workflow.name': 1 }),
    ]));
  });

  it('refuses a second lock for the same schedule and slot', async () => {
    const slotTime = new Date('2026-12-01T08:00:00.000Z');
    const lock = { scheduleId: 'db:64b000000000000000000001', slotTime, instanceId: 'a', acquiredAt: slotTime, expiresAt: new Date(Date.now() + 60_000) };
    await lockModel.create(lock);
    await expect(lockModel.create({ ...lock, instanceId: 'b' })).rejects.toMatchObject({ code: 11000 });
  });
});
