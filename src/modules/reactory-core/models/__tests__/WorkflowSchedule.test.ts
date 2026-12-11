/**
 * WP-40: the WorkflowSchedule model's shape, defaults, rules and indexes.
 */
import mongoose from 'mongoose';
import WorkflowSchedule from '../WorkflowSchedule';

const id = () => new mongoose.Types.ObjectId();

const valid = (overrides: Record<string, unknown> = {}) => ({
  name: 'Nightly report',
  workflow: { nameSpace: 'user-64b000000000000000000001', name: 'Report' },
  schedule: { cron: '0 2 * * *' },
  ownerId: id(),
  clientId: id(),
  clientKey: 'test-client',
  ...overrides,
});

describe('WorkflowSchedule model', () => {
  it('uses the reactory_workflow_schedules collection', () => {
    expect(WorkflowSchedule.collection.collectionName).toBe('reactory_workflow_schedules');
    expect(WorkflowSchedule.modelName).toBe('WorkflowSchedule');
  });

  it('fills in defaults for counters, revision and optional fields', () => {
    const doc = new WorkflowSchedule(valid());
    expect(doc.validateSync()).toBeUndefined();
    const value = doc.toObject();
    expect(value).toMatchObject({
      schedule: { cron: '0 2 * * *', timezone: null, enabled: true },
      workflow: { version: null },
      properties: {},
      runAs: null,
      secretRefs: [],
      lastRunAt: null,
      lastInstanceId: null,
      runCount: 0,
      errorCount: 0,
      lastError: null,
      disabledReason: null,
      revision: 1,
      deletedAt: null,
    });
    expect(value.createdAt).toBeInstanceOf(Date);
    expect(value.updatedAt).toBeInstanceOf(Date);
  });

  it('requires a name, workflow, cron, client id and client key', () => {
    const error = new WorkflowSchedule({}).validateSync();
    expect(Object.keys(error?.errors || {})).toEqual(
      expect.arrayContaining(['name', 'workflow', 'schedule', 'clientId', 'clientKey']),
    );
    const partial = new WorkflowSchedule(valid({ workflow: { nameSpace: 'core' }, schedule: { enabled: true } })).validateSync();
    expect(Object.keys(partial?.errors || {})).toEqual(expect.arrayContaining(['workflow.name', 'schedule.cron']));
  });

  it('refuses runAs on a schedule with an owner, and allows it without one', () => {
    const owned = new WorkflowSchedule(valid({ runAs: { email: 'other@example.test' } })).validateSync();
    expect(owned?.errors.runAs?.message).toMatch(/runs as its owner/);
    const unowned = new WorkflowSchedule(valid({ ownerId: null, runAs: { email: 'ops@example.test' } }));
    expect(unowned.validateSync()).toBeUndefined();
  });

  it('keeps an empty properties object', () => {
    expect(new WorkflowSchedule(valid({ properties: {} })).toObject().properties).toEqual({});
  });

  it('declares the indexes the sync pass and listings use', () => {
    const keys = WorkflowSchedule.schema.indexes().map((index: any) => index[0]);
    expect(keys).toEqual(
      expect.arrayContaining([
        { updatedAt: 1 },
        { ownerId: 1, deletedAt: 1 },
        { clientId: 1, deletedAt: 1 },
        { 'workflow.nameSpace': 1, 'workflow.name': 1 },
      ]),
    );
  });
});
