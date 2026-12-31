/**
 * WP-37: the step approval store against a real MongoDB.
 *
 * The same scenarios as `StepApprovalStore.test.ts`. This is where the
 * conditional update that decides between an answer and an expiry is applied
 * by MongoDB itself.
 *
 * Needs a live MongoDB (7), so it is listed in `test/integrationSuites.js` and
 * runs from `jest.integration.config.ts`, never in the unit pass. It connects
 * to a database created for the run (`reactory-step-approvals-<random>`) on
 * the server named by `WORKFLOW_STEP_APPROVAL_STORE_MONGO_URI`, or else
 * `MONGOOSE`, never to the database the URI names, and drops it at the end.
 *
 * Run:
 *   WORKFLOW_STEP_APPROVAL_STORE_MONGO_URI=mongodb://127.0.0.1:27017/ \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "workflow/approvals/__tests__/StepApprovalStore.mongo"
 */
import mongoose from 'mongoose';
import WorkflowStepApproval, { IWorkflowStepApprovalDocument } from '../../../models/WorkflowStepApproval';
import { MongoStepApprovalStore } from '../MongoStepApprovalStore';
import { describeStepApprovalStore } from './support/stepApprovalStoreScenarios';

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let model: mongoose.Model<IWorkflowStepApprovalDocument>;

function runUri(): string {
  const base = process.env.WORKFLOW_STEP_APPROVAL_STORE_MONGO_URI || process.env.MONGOOSE;
  if (!base) throw new Error('Set WORKFLOW_STEP_APPROVAL_STORE_MONGO_URI (or MONGOOSE) to a MongoDB server this suite may write to.');
  const url = new URL(base);
  url.pathname = `/reactory-step-approvals-${Math.random().toString(36).slice(2, 10)}`;
  return url.toString();
}

beforeAll(async () => {
  connection = await mongoose.createConnection(runUri(), { serverSelectionTimeoutMS: 10_000 }).asPromise();
  model = connection.model<IWorkflowStepApprovalDocument>(
    'WorkflowStepApproval',
    WorkflowStepApproval.schema,
    WorkflowStepApproval.collection.collectionName,
  );
  await model.createIndexes();
});

afterAll(async () => {
  if (connection) {
    await connection.dropDatabase();
    await connection.close();
  }
});

describeStepApprovalStore('MongoDB', () => new MongoStepApprovalStore({ model }));

describe('MongoDB: many servers answering at once', () => {
  it('applies exactly one of ten simultaneous changes to a pending request', async () => {
    const store = new MongoStepApprovalStore({ model });
    const created = await store.create({
      clientKey: 'client-race', clientId: null, tenantId: null, instanceId: 'race', executionId: 'p',
      workflow: { nameSpace: 'user-x', name: 'Race', version: '1.0.0', contentHash: 'b'.repeat(64) },
      ownerId: 'o', starter: { id: 's', email: null, name: null }, step: { id: 'probe', type: 'custom' },
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), fingerprint: 'e'.repeat(64),
      view: { configuration: {}, truncated: false }, privilegedSteps: [],
    });
    const at = new Date();
    const results = await Promise.all(Array.from({ length: 10 }, (_v, index) => store.transition(created.id, ['pending'], index % 2
      ? { status: 'expired', closed: { reason: 'late', at }, wake: true, at }
      : {
        status: 'approved', wake: true, at,
        answer: { by: `approver-${index}`, byEmail: null, at, decision: 'approve', scope: 'once', reason: null, samePerson: false, grant: 'owner' },
      })));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
