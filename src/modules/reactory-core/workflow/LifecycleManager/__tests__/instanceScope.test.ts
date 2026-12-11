/**
 * Run lists limited to a scope: the caller's client, and for callers who may
 * see only their own runs, the runs they started.
 *
 * - every scoped list passes the client as the engine `tenantId`;
 * - MongoDB: the initiator filter keeps runs stamped with the caller's user id,
 *   and runs from before user ids were stamped whose email is the caller's;
 * - other providers: a caller-only list is empty (fail closed);
 * - statistics are counted for the scope's client, cached per client.
 */
jest.mock('../../../../../logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

import { WorkflowLifecycleManager } from '../LifecycleManager';
import { queryInstancesInScope } from '../instanceScope';
import { INITIATOR_INDEXES, initiatorClause, supportsInitiatorFilter } from '../mongoInitiatorQuery';
import { fakeMongoInstanceProvider, IFakeInstanceDoc } from './support/fakeMongoInstanceProvider';

const ALICE = 'a00000000000000000000001';
const BOB = 'a00000000000000000000002';

const run = (id: string, tenantId: string, identity: Record<string, any> | null, minutesAgo: number, extra: Partial<IFakeInstanceDoc> = {}): IFakeInstanceDoc => ({
  _id: id,
  workflowDefinitionId: 'core.Sample@1.0.0',
  version: '1.0.0',
  status: 2,
  createTime: new Date(Date.UTC(2026, 11, 1, 12, 0) - minutesAgo * 60_000),
  tenantId,
  data: identity ? { __identity: identity } : {},
  executionPointers: [],
  ...extra,
});

const DOCS: IFakeInstanceDoc[] = [
  run('r-alice-1', 'client-a', { userId: ALICE, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 1),
  run('r-alice-2', 'client-a', { userId: ALICE, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 2, { workflowDefinitionId: 'core.Other@1.0.0' }),
  run('r-bob', 'client-a', { userId: BOB, userEmail: 'bob@example.test', partnerKey: 'client-a' }, 3),
  // Before user ids were stamped: email only.
  run('r-alice-legacy', 'client-a', { userEmail: 'alice@example.test', partnerKey: 'client-a' }, 4),
  // An email-only run of someone else that happens to share nothing with Alice.
  run('r-carol-legacy', 'client-a', { userEmail: 'carol@example.test', partnerKey: 'client-a' }, 5),
  // A user id that is Bob's but an email that is Alice's: the id decides.
  run('r-mixed', 'client-a', { userId: BOB, userEmail: 'alice@example.test', partnerKey: 'client-a' }, 6),
  run('r-no-identity', 'client-a', null, 7),
  run('r-alice-other-client', 'client-b', { userId: ALICE, userEmail: 'alice@example.test', partnerKey: 'client-b' }, 8),
];

const ids = (result: { instances: any[] }) => result.instances.map((i: any) => i.id);

describe('queryInstancesInScope', () => {
  it('runs the query as given without a scope (internal callers)', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    const result = await queryInstancesInScope(provider, { take: 50 });
    expect(result.total).toBe(DOCS.length);
    expect(provider.queryWorkflowInstances).toHaveBeenCalledWith({ take: 50 });
  });

  it('limits an administrator\'s list to their client and keeps every initiator', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    const result = await queryInstancesInScope(provider, { take: 50 }, { tenantId: 'client-a' });
    expect(provider.queryWorkflowInstances).toHaveBeenCalledWith({ take: 50, tenantId: 'client-a' });
    expect(ids(result).sort()).toEqual(
      ['r-alice-1', 'r-alice-2', 'r-alice-legacy', 'r-bob', 'r-carol-legacy', 'r-mixed', 'r-no-identity'].sort(),
    );
  });

  it('keeps only the caller\'s own runs, by user id, else by email on runs with no user id', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    const result = await queryInstancesInScope(
      provider,
      { take: 50 },
      { tenantId: 'client-a', initiator: { userId: ALICE, email: 'alice@example.test' } },
    );
    expect(ids(result)).toEqual(['r-alice-1', 'r-alice-2', 'r-alice-legacy']);
    expect(result.total).toBe(3);
    // The engine query is not used for a caller-only list.
    expect(provider.queryWorkflowInstances).not.toHaveBeenCalled();
  });

  it('combines the initiator filter with the other filters, sorting and paging', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    const scope = { tenantId: 'client-a', initiator: { userId: ALICE, email: 'alice@example.test' } };

    const byDefinition = await queryInstancesInScope(provider, { workflowDefinitionId: 'core.Other@1.0.0' }, scope);
    expect(ids(byDefinition)).toEqual(['r-alice-2']);

    const page2 = await queryInstancesInScope(provider, { skip: 1, take: 1, sortField: 'createTime', sortOrder: 'desc' }, scope);
    expect(ids(page2)).toEqual(['r-alice-2']);
    expect(page2.total).toBe(3);

    const oldestFirst = await queryInstancesInScope(provider, { sortField: 'createTime', sortOrder: 'asc' }, scope);
    expect(ids(oldestFirst)).toEqual(['r-alice-legacy', 'r-alice-2', 'r-alice-1']);
  });

  it('never lists a run with no identity to a caller-only scope', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    const result = await queryInstancesInScope(provider, {}, { tenantId: 'client-a', initiator: { userId: BOB, email: 'bob@example.test' } });
    expect(ids(result)).toEqual(['r-bob', 'r-mixed']);
  });

  it('lists nothing for a caller with neither a user id nor an email', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    expect(initiatorClause({ userId: null, email: null })).toEqual({ _id: { $exists: false } });
    const result = await queryInstancesInScope(provider, {}, { tenantId: 'client-a', initiator: { userId: null, email: null } });
    expect(result).toEqual({ instances: [], total: 0 });
  });

  it('requests the two partial indexes once per collection', async () => {
    const provider = fakeMongoInstanceProvider(DOCS);
    const scope = { tenantId: 'client-a', initiator: { userId: ALICE, email: 'alice@example.test' } };
    await queryInstancesInScope(provider, {}, scope);
    await queryInstancesInScope(provider, {}, scope);
    await new Promise((resolve) => setImmediate(resolve));

    expect(provider.workflowCollection.createIndex).toHaveBeenCalledTimes(INITIATOR_INDEXES.length);
    expect(provider.workflowCollection.createIndex).toHaveBeenCalledWith(
      { tenantId: 1, 'data.__identity.userId': 1, createTime: -1 },
      expect.objectContaining({
        name: 'idx_workflows_tenant_initiator_created',
        partialFilterExpression: { 'data.__identity.userId': { $exists: true } },
      }),
    );
    expect(provider.workflowCollection.createIndex).toHaveBeenCalledWith(
      { tenantId: 1, 'data.__identity.userEmail': 1, createTime: -1 },
      expect.objectContaining({
        name: 'idx_workflows_tenant_initiator_email_created',
        partialFilterExpression: { 'data.__identity.userEmail': { $exists: true } },
      }),
    );
  });

  it('answers an empty list for a caller-only scope on a provider that cannot filter by initiator', async () => {
    // The SQLite, Postgres and memory providers expose only the engine query.
    const sqlLike = { queryWorkflowInstances: jest.fn().mockResolvedValue({ instances: [{ id: 'x' }], total: 1 }) } as any;
    expect(supportsInitiatorFilter(sqlLike)).toBe(false);

    const callerOnly = await queryInstancesInScope(sqlLike, {}, { tenantId: 'client-a', initiator: { userId: ALICE, email: null } });
    expect(callerOnly).toEqual({ instances: [], total: 0 });
    expect(sqlLike.queryWorkflowInstances).not.toHaveBeenCalled();

    // Administrators still get their client's runs from such a provider.
    const admin = await queryInstancesInScope(sqlLike, { take: 5 }, { tenantId: 'client-a' });
    expect(admin.total).toBe(1);
    expect(sqlLike.queryWorkflowInstances).toHaveBeenCalledWith({ take: 5, tenantId: 'client-a' });
  });
});

describe('WorkflowLifecycleManager with a list scope', () => {
  let manager: WorkflowLifecycleManager;
  let provider: any;
  const aliceOnly = { tenantId: 'client-a', initiator: { userId: ALICE, email: 'alice@example.test' } };

  beforeEach(() => {
    provider = fakeMongoInstanceProvider(DOCS);
    manager = new WorkflowLifecycleManager();
    manager.setPersistence(provider);
  });

  afterEach(async () => {
    await manager.stop();
  });

  it('scopes history, history by definition, by status, search and recent runs', async () => {
    expect((await manager.getWorkflowHistory(undefined, { page: 1, limit: 10 }, aliceOnly)).instances.map((i) => i.id))
      .toEqual(['r-alice-1', 'r-alice-2', 'r-alice-legacy']);
    expect((await manager.getWorkflowHistoryByDefinitionId('core.Sample@1.0.0', undefined, aliceOnly)).instances.map((i) => i.id))
      .toEqual(['r-alice-1', 'r-alice-legacy']);
    expect((await manager.getWorkflowHistoryByStatus(2 as any, undefined, aliceOnly)).pagination.total).toBe(3);
    expect((await manager.searchWorkflowHistory('r-bob', undefined, aliceOnly)).instances).toEqual([]);
    expect((await manager.getRecentWorkflowExecutions(10, aliceOnly)).map((i) => i.id))
      .toEqual(['r-alice-1', 'r-alice-2', 'r-alice-legacy']);
  });

  it('scopes the failed-step details behind a workflow\'s errors', async () => {
    const failed = { status: 6, stepId: 0, retryCount: 0, persistenceData: { message: 'boom' } };
    provider = fakeMongoInstanceProvider([
      run('f-alice', 'client-a', { userId: ALICE, partnerKey: 'client-a' }, 1, { executionPointers: [failed] }),
      run('f-bob', 'client-a', { userId: BOB, partnerKey: 'client-a' }, 2, { executionPointers: [failed] }),
    ]);
    manager.setPersistence(provider);

    expect((await manager.getWorkflowErrorDetails('core.Sample@1.0.0', 10, aliceOnly)).map((d) => d.instanceId)).toEqual(['f-alice']);
    expect((await manager.getWorkflowErrorDetails('core.Sample@1.0.0', 10, { tenantId: 'client-a' })).map((d) => d.instanceId))
      .toEqual(['f-alice', 'f-bob']);
  });

  it('counts statistics for the scope\'s client, cached per client', async () => {
    const forA = await manager.getWorkflowExecutionStats({ tenantId: 'client-a' });
    const forB = await manager.getWorkflowExecutionStats({ tenantId: 'client-b' });
    await manager.getWorkflowExecutionStats({ tenantId: 'client-a' });

    expect(forA.total).toBe(7);
    expect(forB.total).toBe(1);
    expect(provider.getWorkflowInstanceStats).toHaveBeenCalledTimes(2);
    expect(provider.getWorkflowInstanceStats).toHaveBeenCalledWith({ tenantId: 'client-a' });
    expect(provider.getWorkflowInstanceStats).toHaveBeenCalledWith({ tenantId: 'client-b' });

    // Unscoped (internal) statistics still count the whole collection.
    expect((await manager.getWorkflowExecutionStats()).total).toBe(DOCS.length);

    // Invalidation clears the per-client cache too.
    manager.invalidateInstanceStatsCache();
    await manager.getWorkflowExecutionStats({ tenantId: 'client-a' });
    expect(provider.getWorkflowInstanceStats).toHaveBeenCalledTimes(4);
  });
});
