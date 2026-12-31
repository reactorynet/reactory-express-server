/**
 * WP-34: promotion of a user-owned workflow to the trusted tier through
 * ReactoryWorkflowService, against a real MongoDB. The same scenarios as
 * `ReactoryWorkflowService.userPromotion.test.ts`, with the definition store
 * writing to a real `reactory_workflow_definitions` collection, so its queries
 * and its unique index are MongoDB's own.
 *
 * Needs a live MongoDB, so it is listed in `test/integrationSuites.js` and runs
 * from `jest.integration.config.ts`, never in the unit pass. It connects to a
 * database created for the run (`reactory-user-promotion-<random>`) on the
 * server named by `WORKFLOW_DEFINITION_STORE_MONGO_URI`, or else `MONGOOSE`,
 * never to the database the URI names, and drops it at the end.
 *
 * Run:
 *   WORKFLOW_DEFINITION_STORE_MONGO_URI=mongodb://127.0.0.1:27017/ \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "services/Workflow/__tests__/ReactoryWorkflowService.userPromotion.mongo"
 */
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
import WorkflowDefinition, { IWorkflowDefinitionDocument } from '../../../models/WorkflowDefinition';
import { describeUserPromotion } from './support/userPromotionScenarios';

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let model: mongoose.Model<IWorkflowDefinitionDocument>;

function runUri(): string {
  const base = process.env.WORKFLOW_DEFINITION_STORE_MONGO_URI || process.env.MONGOOSE;
  if (!base) throw new Error('Set WORKFLOW_DEFINITION_STORE_MONGO_URI (or MONGOOSE) to a MongoDB server this suite may write to.');
  const url = new URL(base);
  url.pathname = `/reactory-user-promotion-${Math.random().toString(36).slice(2, 10)}`;
  return url.toString();
}

beforeAll(async () => {
  connection = await mongoose.createConnection(runUri(), { serverSelectionTimeoutMS: 10_000 }).asPromise();
  model = connection.model<IWorkflowDefinitionDocument>(
    'WorkflowDefinition',
    WorkflowDefinition.schema,
    WorkflowDefinition.collection.collectionName,
  );
  await model.createIndexes();
});

afterAll(async () => {
  if (connection) {
    await connection.dropDatabase();
    await connection.close();
  }
});

describeUserPromotion('promotion to the trusted tier (MongoDB)', {
  model: () => model,
  reset: async () => {
    await model.deleteMany({});
  },
  all: async () => model.find({}).sort({ createdAt: 1, _id: 1 }).lean(),
});
