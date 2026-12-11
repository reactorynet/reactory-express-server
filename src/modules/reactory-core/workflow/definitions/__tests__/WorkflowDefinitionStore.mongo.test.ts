/**
 * WP-30: the definition store against a real MongoDB.
 *
 * The same scenarios as `WorkflowDefinitionStore.test.ts`, run on a live
 * database. This is where the unique index is enforced by MongoDB itself, and
 * where the in-memory model used by the unit pass is shown to agree with
 * MongoDB on every query the store makes.
 *
 * Needs a live MongoDB, so it is listed in `test/integrationSuites.js` and runs
 * from `jest.integration.config.ts`, never in the unit pass. It connects to
 * `WORKFLOW_DEFINITION_STORE_MONGO_URI`, or else `MONGOOSE`. It creates the
 * model's indexes on `reactory_workflow_definitions` (as server startup does)
 * and writes documents under two client ids generated for the run. It deletes
 * only documents with those client ids and never drops anything.
 *
 * Run:
 *   WORKFLOW_DEFINITION_STORE_MONGO_URI=mongodb://127.0.0.1:27017/reactory-test \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "workflow/definitions/__tests__/WorkflowDefinitionStore.mongo"
 */
import mongoose from 'mongoose';
import WorkflowDefinition, { IWorkflowDefinitionDocument } from '../../../models/WorkflowDefinition';
import { describeWorkflowDefinitionStore, StoreScope } from './support/storeScenarios';

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let model: mongoose.Model<IWorkflowDefinitionDocument>;

const scoped = (scope: StoreScope) => ({
  clientId: { $in: scope.clientIds.map((id) => new mongoose.Types.ObjectId(id)) },
});

const seen = new Set<string>();

beforeAll(async () => {
  const uri = process.env.WORKFLOW_DEFINITION_STORE_MONGO_URI || process.env.MONGOOSE;
  if (!uri) {
    throw new Error('Set WORKFLOW_DEFINITION_STORE_MONGO_URI (or MONGOOSE) to a MongoDB this suite may write to.');
  }
  connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10_000 }).asPromise();
  model = connection.model<IWorkflowDefinitionDocument>(
    'WorkflowDefinition',
    WorkflowDefinition.schema,
    WorkflowDefinition.collection.collectionName,
  );
  await model.createIndexes();
});

afterAll(async () => {
  if (model && seen.size > 0) {
    await model.deleteMany({ clientId: { $in: [...seen].map((id) => new mongoose.Types.ObjectId(id)) } });
  }
  if (connection) await connection.close();
});

describeWorkflowDefinitionStore('WorkflowDefinitionStore (MongoDB)', () => ({
  model,
  reset: async (scope) => {
    scope.clientIds.forEach((id) => seen.add(id));
    await model.deleteMany(scoped(scope));
  },
  documents: async (scope) => model.find(scoped(scope)).lean(),
}));
