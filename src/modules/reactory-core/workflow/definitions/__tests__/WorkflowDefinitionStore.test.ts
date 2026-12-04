/**
 * WP-30: the definition store, against the in-memory model.
 *
 * The scenarios live in `support/storeScenarios.ts`; the same scenarios run
 * against a real MongoDB in `WorkflowDefinitionStore.mongo.test.ts`.
 */
import { createInMemoryWorkflowDefinitionModel } from './support/inMemoryWorkflowDefinitionModel';
import { describeWorkflowDefinitionStore } from './support/storeScenarios';
import {
  WorkflowDefinitionStore,
  isValidWorkflowName,
  userWorkflowNamespace,
  workflowContentHash,
} from '../WorkflowDefinitionStore';
import WorkflowDefinition from '../../../models/WorkflowDefinition';

// `getHarness` runs before every test, so each test gets an empty model.
describeWorkflowDefinitionStore('WorkflowDefinitionStore (in-memory model)', () => {
  const model = createInMemoryWorkflowDefinitionModel();
  return {
    model,
    reset: async () => undefined,
    documents: async () => model.all(),
  };
});

describe('WorkflowDefinitionStore helpers', () => {
  it('builds the namespace from the owner id', () => {
    expect(userWorkflowNamespace('64B000000000000000000001')).toBe('user-64b000000000000000000001');
    expect(() => userWorkflowNamespace('a.b')).toThrow(/ObjectId/);
  });

  it('validates names against [A-Za-z][A-Za-z0-9_-]*', () => {
    expect(isValidWorkflowName('Flow_1-a')).toBe(true);
    expect(isValidWorkflowName('1flow')).toBe(false);
    expect(isValidWorkflowName(undefined)).toBe(false);
  });

  it('hashes content, not formatting or the version', () => {
    const a = workflowContentHash('name: x\nversion: 1.0.0\nsteps: [{ id: a, type: log }]\n', 'user-1', 'n');
    const b = workflowContentHash('# note\nsteps:\n  - type: log\n    id: a\nversion: 2.0.0\n', 'user-1', 'n');
    const c = workflowContentHash('steps:\n  - type: log\n    id: b\n', 'user-1', 'n');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(workflowContentHash('steps: [', 'user-1', 'n')).toBeNull();
    expect(workflowContentHash('steps: []', 'user-1', 'n')).not.toBe(workflowContentHash('steps: []', 'user-1', 'm'));
  });

  it('uses the WorkflowDefinition model when none is injected', () => {
    const store = new WorkflowDefinitionStore();
    expect((store as any).model).toBe(WorkflowDefinition);
  });
});
