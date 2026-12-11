/**
 * An in-memory stand-in for the MongoDB persistence provider's read surface.
 *
 * It keeps engine instance documents in an array and evaluates MongoDB filters
 * with `sift` (the matcher mongoose itself depends on), so the filter the real
 * provider builds (`MongoDBPersistence.prototype.buildFilter`, reused here) and
 * the initiator clause added by `mongoInitiatorQuery.ts` are evaluated with
 * MongoDB semantics, including `{ field: null }` matching a missing field.
 *
 * `mongoInitiatorQuery.mongo.test.ts` runs the same queries against a real
 * MongoDB.
 */
import sift from 'sift';
import { MongoDBPersistence } from '@reactorynet/workflow-es-mongodb';

export interface IFakeInstanceDoc {
  _id: string;
  workflowDefinitionId: string;
  version?: string;
  status: number;
  createTime: Date;
  completeTime?: Date | null;
  tenantId?: string;
  description?: string | null;
  data?: Record<string, any>;
  executionPointers?: any[];
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value), (key, v) =>
  ((key === 'createTime' || key === 'completeTime') && typeof v === 'string' ? new Date(v) : v));

export function fakeMongoInstanceProvider(docs: IFakeInstanceDoc[]) {
  const matching = (filter: Record<string, any>) => docs.filter(sift(filter as any));

  const workflowCollection = {
    find: jest.fn((filter: Record<string, any>) => {
      let rows = matching(filter).map(clone);
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          const keys = Object.keys(spec);
          rows = [...rows].sort((a: any, b: any) => {
            for (const key of keys) {
              const av = a[key] instanceof Date ? a[key].getTime() : a[key];
              const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
              if (av === bv) continue;
              return (av > bv ? 1 : -1) * spec[key];
            }
            return 0;
          });
          return cursor;
        },
        skip(n: number) { rows = rows.slice(n); return cursor; },
        limit(n: number) { rows = rows.slice(0, n); return cursor; },
        async toArray() { return rows; },
      };
      return cursor;
    }),
    countDocuments: jest.fn(async (filter: Record<string, any>) => matching(filter).length),
    createIndex: jest.fn(async (_spec: any, options: any) => options?.name ?? 'index'),
  };

  const provider: any = {
    workflowCollection,
    escapeRegex: (MongoDBPersistence.prototype as any).escapeRegex,
    buildFilter(query: any) {
      return (MongoDBPersistence.prototype as any).buildFilter.call(provider, query);
    },
    queryWorkflowInstances: jest.fn(async (query: any) => {
      const filter = provider.buildFilter(query);
      const rows = matching(filter)
        .sort((a, b) => b.createTime.getTime() - a.createTime.getTime())
        .slice(query.skip ?? 0, (query.skip ?? 0) + Math.min(query.take ?? 50, 500))
        .map((doc) => ({ ...clone(doc), id: doc._id }));
      return { instances: rows, total: matching(filter).length };
    }),
    getWorkflowInstance: jest.fn(async (id: string) => {
      const doc = docs.find((d) => d._id === id);
      return doc ? { ...clone(doc), id: doc._id } : null;
    }),
    getWorkflowInstanceStats: jest.fn(async (query: any = {}) => {
      const rows = matching(provider.buildFilter(query));
      const byStatus: Record<number, number> = {};
      rows.forEach((row) => { byStatus[row.status] = (byStatus[row.status] ?? 0) + 1; });
      return {
        total: rows.length,
        byStatus,
        averageCompletionTimeMs: null,
        byDefinition: [],
        instancesWithFailedSteps: {},
      };
    }),
  };
  return provider;
}
