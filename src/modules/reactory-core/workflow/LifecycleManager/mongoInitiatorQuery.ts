/**
 * Interim initiator filter for the MongoDB persistence provider.
 *
 * The engine's `WorkflowInstanceQuery` can filter by tenant but not by who
 * started a run. Until the engine carries an initiator field in all its
 * providers, a list for a caller who may see only their own runs is answered
 * here, for MongoDB only, by filtering on the identity stamped in the instance
 * data:
 *
 * - `data.__identity.userId` equals the caller's user id; or
 * - the run has no `userId` (started before user ids were stamped) and
 *   `data.__identity.userEmail` equals the caller's email.
 *
 * The provider's own filter (`buildFilter`) is reused for every other field, so
 * tenant, definition, status, date and search filters behave exactly as in
 * `queryWorkflowInstances`; sorting, paging and the 500-row cap match it too.
 *
 * Two partial indexes back the two branches. They are requested once per
 * collection, on first use, without waiting: building an index on a large
 * collection must not hold up a request, and a missing index only costs speed.
 */
import logger from '../../../../logging';
import type { WorkflowInstance, WorkflowInstanceQuery } from '@reactorynet/workflow-es';

/** Who a caller-only list is for. */
export interface IInstanceInitiator {
  userId: string | null;
  email: string | null;
}

/** The parts of the MongoDB provider this adapter uses. */
interface IMongoInstanceProvider {
  workflowCollection: {
    find: (filter: Record<string, any>) => any;
    countDocuments: (filter: Record<string, any>) => Promise<number>;
    createIndex?: (spec: Record<string, any>, options?: Record<string, any>) => Promise<unknown>;
  };
  buildFilter: (query: WorkflowInstanceQuery) => Record<string, any>;
}

export const INITIATOR_USER_FIELD = 'data.__identity.userId';
export const INITIATOR_EMAIL_FIELD = 'data.__identity.userEmail';

/** The indexes behind the initiator filter, one per branch. */
export const INITIATOR_INDEXES: ReadonlyArray<{ spec: Record<string, 1 | -1>; options: Record<string, any> }> = Object.freeze([
  {
    spec: { tenantId: 1, [INITIATOR_USER_FIELD]: 1, createTime: -1 },
    options: {
      name: 'idx_workflows_tenant_initiator_created',
      partialFilterExpression: { [INITIATOR_USER_FIELD]: { $exists: true } },
    },
  },
  {
    spec: { tenantId: 1, [INITIATOR_EMAIL_FIELD]: 1, createTime: -1 },
    options: {
      name: 'idx_workflows_tenant_initiator_email_created',
      partialFilterExpression: { [INITIATOR_EMAIL_FIELD]: { $exists: true } },
    },
  },
]);

/** Matches no document. */
const MATCH_NOTHING = { _id: { $exists: false } };

/** Whether `provider` is the MongoDB provider (or something with its shape). */
export function supportsInitiatorFilter(provider: unknown): provider is IMongoInstanceProvider {
  const candidate = provider as IMongoInstanceProvider | null | undefined;
  return !!candidate
    && typeof candidate.buildFilter === 'function'
    && !!candidate.workflowCollection
    && typeof candidate.workflowCollection.find === 'function'
    && typeof candidate.workflowCollection.countDocuments === 'function';
}

/** The initiator branches: one per way a run can name the caller. */
function initiatorBranches(initiator: IInstanceInitiator): Record<string, any>[] {
  const branches: Record<string, any>[] = [];
  if (initiator.userId) {
    branches.push({ [INITIATOR_USER_FIELD]: initiator.userId });
  }
  if (initiator.email) {
    // `null` matches a missing field as well as an explicit null.
    branches.push({ [INITIATOR_USER_FIELD]: null, [INITIATOR_EMAIL_FIELD]: initiator.email });
  }
  return branches;
}

/** The MongoDB clause that keeps the runs `initiator` started. */
export function initiatorClause(initiator: IInstanceInitiator): Record<string, any> {
  const branches = initiatorBranches(initiator);
  if (branches.length === 0) return MATCH_NOTHING;
  return branches.length === 1 ? branches[0] : { $or: branches };
}

/**
 * The provider's filter for `query` with the initiator clause added.
 *
 * The `$or` is the top level, with the provider's filter repeated in each
 * branch. MongoDB decides whether a partial index may serve a query from the
 * predicate it is planning; under a top-level `$or` it plans each branch on its
 * own, so each branch can use the partial index its field implies. Nested under
 * an `$and`, neither partial index would be considered.
 */
export function initiatorFilter(base: Record<string, any>, initiator: IInstanceInitiator): Record<string, any> {
  const branches = initiatorBranches(initiator);
  if (branches.length === 0) return MATCH_NOTHING;
  const scoped = branches.map((branch) => ({ $and: [base, branch] }));
  return scoped.length === 1 ? scoped[0] : { $or: scoped };
}

const indexedCollections = new WeakSet<object>();

/**
 * Requests the initiator indexes on the provider's collection, once per
 * collection and without waiting. Failures are logged.
 */
export function ensureInitiatorIndexes(provider: IMongoInstanceProvider): void {
  const collection = provider.workflowCollection as any;
  if (!collection || typeof collection.createIndex !== 'function' || indexedCollections.has(collection)) return;
  indexedCollections.add(collection);
  INITIATOR_INDEXES.forEach(({ spec, options }) => {
    Promise.resolve()
      .then(() => collection.createIndex(spec, options))
      .catch((error: unknown) => {
        logger.warn(`Could not create workflow index ${options.name} (performance only)`, error);
      });
  });
}

/**
 * `queryWorkflowInstances` with the initiator filter added. Same result shape:
 * the matching instances, with `id` set, and the unpaged total.
 */
export async function queryMongoInstancesByInitiator(
  provider: IMongoInstanceProvider,
  query: WorkflowInstanceQuery,
  initiator: IInstanceInitiator,
): Promise<{ instances: WorkflowInstance[]; total: number }> {
  ensureInitiatorIndexes(provider);
  const filter = initiatorFilter(provider.buildFilter(query), initiator);
  const sortField = query.sortField ?? 'createTime';
  const sortOrder = (query.sortOrder ?? 'desc') === 'asc' ? 1 : -1;
  const skip = Math.max(0, query.skip ?? 0);
  const take = Math.min(query.take ?? 50, 500);

  const total = await provider.workflowCollection.countDocuments(filter);
  const docs: any[] = await provider.workflowCollection
    .find(filter)
    .sort({ [sortField]: sortOrder, _id: 1 })
    .skip(skip)
    .limit(take)
    .toArray();

  const instances = docs.map((doc) => {
    doc.id = doc._id?.toString?.() ?? doc.id;
    return doc as WorkflowInstance;
  });
  return { instances, total };
}
