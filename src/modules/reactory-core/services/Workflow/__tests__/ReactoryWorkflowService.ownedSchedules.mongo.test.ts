/**
 * WP-41: personal schedules through ReactoryWorkflowService, against a real
 * MongoDB. The same scenarios as `ReactoryWorkflowService.ownedSchedules.test.ts`,
 * with the schedule store writing to a real `reactory_workflow_schedules`
 * collection, so its queries (owner listings, revision-guarded writes, soft
 * deletes) are MongoDB's own. The keychain stays in memory: it has its own
 * MongoDB suite.
 *
 * Needs a live MongoDB, so it is listed in `test/integrationSuites.js` and runs
 * from `jest.integration.config.ts`, never in the unit pass. It connects to a
 * database created for the run (`reactory-owned-schedules-<random>`) on the
 * server named by `WORKFLOW_SCHEDULE_STORE_MONGO_URI`, or else `MONGOOSE`,
 * never to the database the URI names, and drops it at the end.
 *
 * Run:
 *   WORKFLOW_SCHEDULE_STORE_MONGO_URI=mongodb://127.0.0.1:27017/ \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "services/Workflow/__tests__/ReactoryWorkflowService.ownedSchedules.mongo"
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

import mongoose from 'mongoose';
import WorkflowSchedule, { IWorkflowScheduleDocument } from '../../../models/WorkflowSchedule';
import { describeOwnedSchedules } from './support/ownedScheduleScenarios';

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let scheduleModel: mongoose.Model<IWorkflowScheduleDocument>;

function runUri(): string {
  const base = process.env.WORKFLOW_SCHEDULE_STORE_MONGO_URI || process.env.MONGOOSE;
  if (!base) throw new Error('Set WORKFLOW_SCHEDULE_STORE_MONGO_URI (or MONGOOSE) to a MongoDB server this suite may write to.');
  const url = new URL(base);
  url.pathname = `/reactory-owned-schedules-${Math.random().toString(36).slice(2, 10)}`;
  return url.toString();
}

beforeAll(async () => {
  connection = await mongoose.createConnection(runUri(), { serverSelectionTimeoutMS: 10_000 }).asPromise();
  scheduleModel = connection.model<IWorkflowScheduleDocument>(
    'WorkflowSchedule',
    WorkflowSchedule.schema,
    WorkflowSchedule.collection.collectionName,
  );
  await scheduleModel.createIndexes();
});

afterAll(async () => {
  if (connection) {
    await connection.dropDatabase();
    await connection.close();
  }
});

describeOwnedSchedules('personal schedules (MongoDB)', {
  model: () => scheduleModel,
  reset: async () => {
    await scheduleModel.deleteMany({});
  },
  all: async () => scheduleModel.find({}).sort({ createdAt: 1 }).lean(),
});
