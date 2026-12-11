/**
 * The interim initiator filter against a real MongoDB, through the real
 * workflow-es MongoDB provider.
 *
 * Integration suite (test/integrationSuites.js). It needs a live MongoDB, from
 * WORKFLOW_INSTANCE_SCOPE_MONGO_URI or else MONGOOSE. It never uses the
 * database those name: it connects to a database created for the run
 * (`reactory-instance-scope-<random>`) and drops it at the end.
 *
 * It pins what the in-memory suite cannot: that MongoDB itself evaluates the
 * clause as intended (`{ userId: null }` matching a missing field), that the
 * provider's own filter is reused, and that both partial indexes are created
 * and chosen by the planner for the two branches.
 */
import { MongoDBPersistence } from '@reactorynet/workflow-es-mongodb';
import { WorkflowLifecycleManager } from '../LifecycleManager';
import { INITIATOR_INDEXES, ensureInitiatorIndexes, initiatorFilter, queryMongoInstancesByInitiator } from '../mongoInitiatorQuery';

jest.setTimeout(60000);

const ALICE = 'a00000000000000000000001';
const BOB = 'a00000000000000000000002';

function runUri(): string {
  const base = process.env.WORKFLOW_INSTANCE_SCOPE_MONGO_URI || process.env.MONGOOSE;
  if (!base) throw new Error('Set WORKFLOW_INSTANCE_SCOPE_MONGO_URI or MONGOOSE to run this suite');
  const url = new URL(base);
  url.pathname = `/reactory-instance-scope-${Math.random().toString(36).slice(2, 10)}`;
  return url.toString();
}

const instance = (tenantId: string, identity: Record<string, any> | null, minutesAgo: number, definition = 'core.Sample@1.0.0') => ({
  workflowDefinitionId: definition,
  version: '1.0.0',
  description: null as string | null,
  status: 2,
  createTime: new Date(Date.UTC(2026, 11, 1, 12, 0) - minutesAgo * 60_000),
  completeTime: null as Date | null,
  tenantId,
  data: identity ? { __identity: identity } : {},
  executionPointers: [] as any[],
  nextExecution: null as number | null,
});

describe('initiator filter on MongoDB', () => {
  let provider: any;
  const created: Record<string, string> = {};

  beforeAll(async () => {
    provider = new MongoDBPersistence(runUri());
    await provider.connect;
    const seed: Array<[string, any]> = [
      ['alice-1', instance('client-a', { userId: ALICE, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 1)],
      ['alice-2', instance('client-a', { userId: ALICE, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 2, 'core.Other@1.0.0')],
      ['bob', instance('client-a', { userId: BOB, userEmail: 'bob@example.test', partnerKey: 'client-a' }, 3)],
      ['alice-legacy', instance('client-a', { userEmail: 'alice@example.test', partnerKey: 'client-a' }, 4)],
      ['alice-null-id', instance('client-a', { userId: null, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 5)],
      ['mixed', instance('client-a', { userId: BOB, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 6)],
      ['no-identity', instance('client-a', null, 7)],
      ['alice-other-client', instance('client-b', { userId: ALICE, userEmail: 'alice@example.test', partnerKey: 'client-b' }, 8)],
    ];
    for (const [name, doc] of seed) {
      created[name] = await provider.createNewWorkflow(doc);
    }
  });

  afterAll(async () => {
    if (provider) {
      await provider.db?.dropDatabase();
      await provider.client?.close();
    }
  });

  const namesOf = (result: { instances: any[] }) => {
    const byId = Object.fromEntries(Object.entries(created).map(([name, id]) => [id, name]));
    return result.instances.map((i: any) => byId[i.id]);
  };

  it('keeps the caller\'s runs by user id, and email-only runs by email, within the tenant', async () => {
    const result = await queryMongoInstancesByInitiator(
      provider,
      { tenantId: 'client-a', take: 50 },
      { userId: ALICE, email: 'alice@example.test' },
    );
    expect(namesOf(result)).toEqual(['alice-1', 'alice-2', 'alice-legacy', 'alice-null-id']);
    expect(result.total).toBe(4);
  });

  it('reuses the provider filter, sorting and paging', async () => {
    const initiator = { userId: ALICE, email: 'alice@example.test' };
    expect(namesOf(await queryMongoInstancesByInitiator(provider, { tenantId: 'client-a', workflowDefinitionId: 'core.Other@1.0.0' }, initiator)))
      .toEqual(['alice-2']);
    expect(namesOf(await queryMongoInstancesByInitiator(provider, { tenantId: 'client-a', workflowDefinitionId: 'core.*' }, initiator)))
      .toEqual(['alice-1', 'alice-2', 'alice-legacy', 'alice-null-id']);
    const page = await queryMongoInstancesByInitiator(provider, { tenantId: 'client-a', skip: 1, take: 2, sortOrder: 'asc' }, initiator);
    expect(namesOf(page)).toEqual(['alice-legacy', 'alice-2']);
    expect(page.total).toBe(4);
  });

  it('never matches a run with no identity, or another user\'s run', async () => {
    const result = await queryMongoInstancesByInitiator(provider, { tenantId: 'client-a' }, { userId: BOB, email: 'bob@example.test' });
    expect(namesOf(result)).toEqual(['bob', 'mixed']);
  });

  it('creates both partial indexes, and the planner uses them for each branch', async () => {
    ensureInitiatorIndexes(provider);
    // ensureInitiatorIndexes does not wait; create them here to inspect them.
    for (const { spec, options } of INITIATOR_INDEXES) {
      await provider.workflowCollection.createIndex(spec, options);
    }
    const indexes = await provider.workflowCollection.indexes();
    const names = indexes.map((i: any) => i.name);
    expect(names).toEqual(expect.arrayContaining(INITIATOR_INDEXES.map((i) => i.options.name)));

    const filter = initiatorFilter(provider.buildFilter({ tenantId: 'client-a' }), { userId: ALICE, email: 'alice@example.test' });
    const plan = JSON.stringify(await provider.workflowCollection.find(filter).sort({ createTime: -1, _id: 1 }).explain('queryPlanner'));
    expect(plan).toContain('idx_workflows_tenant_initiator_created');
    expect(plan).toContain('idx_workflows_tenant_initiator_email_created');
  });

  it('serves the lifecycle manager\'s scoped history from the real provider', async () => {
    const manager = new WorkflowLifecycleManager();
    manager.setPersistence(provider);
    try {
      const aliceOnly = { tenantId: 'client-a', initiator: { userId: ALICE, email: 'alice@example.test' } };
      const history = await manager.getWorkflowHistory(undefined, { page: 1, limit: 10 }, aliceOnly);
      expect(namesOf(history)).toEqual(['alice-1', 'alice-2', 'alice-legacy', 'alice-null-id']);

      const operator = await manager.getWorkflowHistory(undefined, { page: 1, limit: 10 }, { tenantId: 'client-a' });
      expect(operator.pagination.total).toBe(7);

      const stats = await manager.getWorkflowExecutionStats({ tenantId: 'client-b' });
      expect(stats.total).toBe(1);
    } finally {
      await manager.stop();
    }
  });
});
