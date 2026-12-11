/**
 * In-memory stand-ins for the `WorkflowSchedule` and `SchedulerLock` models,
 * for unit tests.
 *
 * The schedule model implements only what `MongoScheduleStore` calls: `find`
 * and `findOne` (with `sort` and `lean`), `create`, `findOneAndUpdate` with
 * `$set` and `$inc`, plus `deleteOne` for tests. Filters support equality (null
 * matches missing), dotted paths, `$gt`, `$ne` and `$in`. Anything else throws,
 * so the fake cannot silently drift from what the store does. Documents are
 * cast and validated by the real Mongoose model.
 *
 * The lock model enforces the unique (scheduleId, slotTime) index with a
 * duplicate-key error shaped like MongoDB's (code 11000).
 *
 * `ScheduleStore.mongo.test.ts` runs the same scenarios against a real MongoDB.
 */
import mongoose from 'mongoose';
import WorkflowSchedule from '../../../../models/WorkflowSchedule';

type Doc = Record<string, any>;
type Filter = Record<string, any>;

const isOperatorObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof mongoose.Types.ObjectId) &&
  Object.keys(value as object).length > 0 &&
  Object.keys(value as object).every((key) => key.startsWith('$'));

const getPath = (doc: Doc, path: string): unknown =>
  path.split('.').reduce<any>((value, key) => (value === null || value === undefined ? undefined : value[key]), doc);

const isNil = (value: unknown) => value === null || value === undefined;

const sameScalar = (a: unknown, b: unknown): boolean => {
  if (isNil(a) || isNil(b)) return isNil(a) && isNil(b);
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  return String(a) === String(b);
};

const compare = (a: unknown, b: unknown): number => {
  if (isNil(a) || isNil(b)) return (isNil(a) ? 0 : 1) - (isNil(b) ? 0 : 1);
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

const matchesValue = (actual: unknown, expected: unknown): boolean => {
  if (isOperatorObject(expected)) {
    return Object.entries(expected).every(([operator, operand]) => {
      switch (operator) {
        case '$ne':
          return !matchesValue(actual, operand);
        case '$in':
          return (operand as unknown[]).some((candidate) => matchesValue(actual, candidate));
        case '$gt':
          return !isNil(actual) && compare(actual, operand) > 0;
        default:
          throw new Error(`In-memory WorkflowSchedule model: unsupported operator ${operator}`);
      }
    });
  }
  if (Array.isArray(actual)) return actual.some((element) => sameScalar(element, expected));
  return sameScalar(actual, expected);
};

const matches = (doc: Doc, filter: Filter): boolean =>
  Object.entries(filter).every(([path, expected]) => matchesValue(getPath(doc, path), expected));

/** Cast and validate through the real model, returning a plain object. */
const hydrate = (fields: Doc): Doc => {
  const document = new WorkflowSchedule(fields);
  const error = document.validateSync();
  if (error) throw error;
  return document.toObject();
};

const copy = (doc: Doc): Doc => new WorkflowSchedule(doc).toObject();

class InMemoryQuery<T> implements PromiseLike<T> {
  private sortSpec: Record<string, 1 | -1> | null = null;

  constructor(private readonly run: (query: InMemoryQuery<T>) => T) {}

  sort(spec: Record<string, 1 | -1>): this {
    this.sortSpec = spec;
    return this;
  }

  lean<R = T>(): Promise<R> {
    return Promise.resolve().then(() => this.run(this) as unknown as R);
  }

  exec(): Promise<T> {
    return this.lean<T>();
  }

  then<R1 = T, R2 = never>(
    onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.lean<T>().then(onFulfilled, onRejected);
  }

  order(docs: Doc[]): Doc[] {
    if (!this.sortSpec) return [...docs];
    const entries = Object.entries(this.sortSpec);
    return [...docs].sort((a, b) => {
      for (const [path, direction] of entries) {
        const diff = compare(getPath(a, path), getPath(b, path));
        if (diff !== 0) return diff * direction;
      }
      return 0;
    });
  }
}

export interface InMemoryWorkflowScheduleModel {
  find(filter: Filter): InMemoryQuery<Doc[]>;
  findOne(filter: Filter): InMemoryQuery<Doc | null>;
  create(fields: Doc): Promise<{ toObject(): Doc }>;
  findOneAndUpdate(
    filter: Filter,
    update: { $set?: Doc; $inc?: Record<string, number> },
    options?: { new?: boolean },
  ): InMemoryQuery<Doc | null>;
  deleteOne(filter: Filter): Promise<{ deletedCount: number }>;
  /** Every stored document, for assertions. */
  all(): Doc[];
}

export const createInMemoryWorkflowScheduleModel = (): InMemoryWorkflowScheduleModel => {
  let documents: Doc[] = [];

  const applyUpdate = (doc: Doc, update: { $set?: Doc; $inc?: Record<string, number> }): Doc => {
    const keys = Object.keys(update);
    if (keys.some((key) => key !== '$set' && key !== '$inc')) {
      throw new Error(`In-memory WorkflowSchedule model: unsupported update ${keys.join(', ')}`);
    }
    const next: Doc = { ...doc, ...(update.$set || {}) };
    for (const [path, amount] of Object.entries(update.$inc || {})) {
      if (path.includes('.')) throw new Error(`In-memory WorkflowSchedule model: unsupported $inc path ${path}`);
      next[path] = (Number(next[path]) || 0) + amount;
    }
    return hydrate(next);
  };

  return {
    find: (filter) => {
      const query: InMemoryQuery<Doc[]> = new InMemoryQuery<Doc[]>(() =>
        query.order(documents.filter((doc) => matches(doc, filter))).map(copy),
      );
      return query;
    },

    findOne: (filter) => {
      const query: InMemoryQuery<Doc | null> = new InMemoryQuery<Doc | null>(() => {
        const [first] = query.order(documents.filter((doc) => matches(doc, filter)));
        return first ? copy(first) : null;
      });
      return query;
    },

    create: async (fields) => {
      const doc = hydrate(fields);
      documents.push(doc);
      return { toObject: () => copy(doc) };
    },

    findOneAndUpdate: (filter, update, options = {}) =>
      new InMemoryQuery<Doc | null>(() => {
        const index = documents.findIndex((doc) => matches(doc, filter));
        if (index < 0) return null;
        const before = documents[index];
        const after = applyUpdate(before, update);
        documents = documents.map((doc, position) => (position === index ? after : doc));
        return copy(options.new ? after : before);
      }),

    deleteOne: async (filter) => {
      const before = documents.length;
      const index = documents.findIndex((doc) => matches(doc, filter));
      if (index >= 0) documents = documents.filter((_, position) => position !== index);
      return { deletedCount: before - documents.length };
    },

    all: () => documents.map(copy),
  };
};

export interface InMemorySchedulerLockModel {
  create(doc: { scheduleId: string; slotTime: Date; instanceId: string }): Promise<unknown>;
  all(): Array<{ scheduleId: string; slotTime: Date; instanceId: string }>;
}

export const createInMemorySchedulerLockModel = (): InMemorySchedulerLockModel => {
  const locks: Array<{ scheduleId: string; slotTime: Date; instanceId: string }> = [];
  return {
    create: async (doc) => {
      const clash = locks.find(
        (lock) => lock.scheduleId === doc.scheduleId && lock.slotTime.getTime() === doc.slotTime.getTime(),
      );
      if (clash) {
        throw Object.assign(new Error('E11000 duplicate key error index: scheduleId_1_slotTime_1'), { code: 11000 });
      }
      locks.push({ scheduleId: doc.scheduleId, slotTime: new Date(doc.slotTime), instanceId: doc.instanceId });
      return doc;
    },
    all: () => locks.map((lock) => ({ ...lock })),
  };
};
