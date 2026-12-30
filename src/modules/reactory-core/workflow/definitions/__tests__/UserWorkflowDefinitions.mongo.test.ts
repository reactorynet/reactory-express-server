/**
 * WP-31: user-owned definitions in the runner, against a real MongoDB.
 *
 * The same scenarios as `UserWorkflowDefinitions.test.ts`, on a live database:
 * the sync pass's queries (`listRunnable`, `changedSince`, `listVersions`,
 * `getById`) and the `updatedAt` index run on MongoDB itself, which shows the
 * in-memory model used by the unit pass agrees with it.
 *
 * Needs a live MongoDB, so it is listed in `test/integrationSuites.js` and runs
 * from `jest.integration.config.ts`, never in the unit pass. It connects to a
 * database created for the run (`reactory-user-definitions-<random>`) on the
 * server named by `WORKFLOW_DEFINITION_STORE_MONGO_URI`, or else `MONGOOSE`,
 * never to the database the URI names, and drops it at the end.
 *
 * Run:
 *   WORKFLOW_DEFINITION_STORE_MONGO_URI=mongodb://127.0.0.1:27017/ \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "workflow/definitions/__tests__/UserWorkflowDefinitions.mongo"
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import mongoose from 'mongoose';
import WorkflowDefinition, { IWorkflowDefinitionDocument } from '../../../models/WorkflowDefinition';
import { describeUserWorkflowDefinitions } from './support/runnerScenarios';
import { describeWorkflowPromotion } from './support/promotionScenarios';
import type { StoreScope } from './support/storeScenarios';

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let model: mongoose.Model<IWorkflowDefinitionDocument>;

function runUri(): string {
  const base = process.env.WORKFLOW_DEFINITION_STORE_MONGO_URI || process.env.MONGOOSE;
  if (!base) throw new Error('Set WORKFLOW_DEFINITION_STORE_MONGO_URI (or MONGOOSE) to a MongoDB server this suite may write to.');
  const url = new URL(base);
  url.pathname = `/reactory-user-definitions-${Math.random().toString(36).slice(2, 10)}`;
  return url.toString();
}

const scoped = (scope: StoreScope) => ({
  clientId: { $in: scope.clientIds.map((id) => new mongoose.Types.ObjectId(id)) },
});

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

describe('the definition collection on MongoDB', () => {
  it('has the sync index', async () => {
    const indexes = await model.collection.indexes();
    expect(indexes.some((index) => JSON.stringify(index.key) === JSON.stringify({ updatedAt: 1 }))).toBe(true);
  });
});

describeUserWorkflowDefinitions('UserWorkflowDefinitions (MongoDB)', () => ({
  model,
  reset: async (scope) => {
    await model.deleteMany(scoped(scope));
  },
  documents: async (scope) => model.find(scoped(scope)).lean(),
}));

describeWorkflowPromotion('Promotion to the trusted tier (MongoDB)', () => ({
  model,
  reset: async (scope) => {
    await model.deleteMany(scoped(scope));
  },
  documents: async (scope) => model.find(scoped(scope)).lean(),
}));
