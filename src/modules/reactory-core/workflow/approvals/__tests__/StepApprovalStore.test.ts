/**
 * WP-37: the in-memory step approval store used by the engine suites keeps
 * the store's contract. The same scenarios run against MongoDB in
 * `StepApprovalStore.mongo.test.ts`.
 */
import { InMemoryStepApprovalStore } from './support/InMemoryStepApprovalStore';
import { describeStepApprovalStore } from './support/stepApprovalStoreScenarios';
import { MongoStepApprovalStore, StepApprovalStoreUnavailableError } from '../MongoStepApprovalStore';

describeStepApprovalStore('in memory', () => new InMemoryStepApprovalStore());

describe('the MongoDB store without a connection', () => {
  it('fails at once, rather than waiting for the database', async () => {
    const store = new MongoStepApprovalStore();
    await expect(store.findDue(new Date(), 10)).rejects.toBeInstanceOf(StepApprovalStoreUnavailableError);
    await expect(store.latestForExecution('run', 'pointer')).rejects.toBeInstanceOf(StepApprovalStoreUnavailableError);
  });
});
