/**
 * An in-memory stand-in for the `WorkflowDefinition` model, for unit tests.
 *
 * It implements only what `WorkflowDefinitionStore` calls: `find`, `findOne`
 * (with `select`, `sort`, `skip`, `limit`, `lean`), `create`,
 * `findOneAndUpdate` and `updateMany` with `$set`. Filters support equality
 * (array fields match on any element, null matches missing), dotted paths,
 * `$ne`, `$in` and `$gt` (dates only). Anything else throws, so the fake cannot silently drift
 * from what the store does.
 *
 * Documents are cast and validated by the real Mongoose model, and the unique
 * index on `nameSpace`, `name` and `version` is enforced with a duplicate-key
 * error shaped like MongoDB's (code 11000). `WorkflowDefinitionStore.mongo.test.ts`
 * runs the same scenarios against a real MongoDB.
 */
import mongoose from 'mongoose';
import WorkflowDefinition from '../../../../models/WorkflowDefinition';

type Doc = Record<string, any>;
type Filter = Record<string, any>;

const isOperatorObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof mongoose.Types.ObjectId) &&
  Object.keys(value as object).every((key) => key.startsWith('$'));

const getPath = (doc: Doc, path: string): unknown =>
  path.split('.').reduce<any>((value, key) => (value === null || value === undefined ? undefined : value[key]), doc);

const sameScalar = (a: unknown, b: unknown): boolean => {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  return String(a) === String(b);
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
          return actual instanceof Date && operand instanceof Date && actual.getTime() > operand.getTime();
        default:
          throw new Error(`In-memory WorkflowDefinition model: unsupported operator ${operator}`);
      }
    });
  }
  if (Array.isArray(actual)) return actual.some((element) => sameScalar(element, expected));
  return sameScalar(actual, expected);
};

const matches = (doc: Doc, filter: Filter): boolean =>
  Object.entries(filter).every(([path, expected]) => matchesValue(getPath(doc, path), expected));

const compareForSort = (a: unknown, b: unknown): number => {
  const rank = (value: unknown) => (value === null || value === undefined ? 0 : 1);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (rank(a) === 0) return 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

/** Cast and validate through the real model, returning a plain object. */
const hydrate = (fields: Doc): Doc => {
  const document = new WorkflowDefinition(fields);
  const error = document.validateSync();
  if (error) throw error;
  return document.toObject();
};

const copy = (doc: Doc): Doc => new WorkflowDefinition(doc).toObject();

class InMemoryQuery<T> implements PromiseLike<T> {
  private sortSpec: Record<string, 1 | -1> | null = null;
  private skipCount = 0;
  private limitCount = 0;

  constructor(private readonly run: (query: InMemoryQuery<T>) => T) {}

  select(): this {
    return this;
  }

  sort(spec: Record<string, 1 | -1>): this {
    this.sortSpec = spec;
    return this;
  }

  skip(count: number): this {
    this.skipCount = count;
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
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

  /** Apply sort, skip and limit to a result list. */
  page(docs: Doc[]): Doc[] {
    let result = [...docs];
    if (this.sortSpec) {
      const entries = Object.entries(this.sortSpec);
      result.sort((a, b) => {
        for (const [path, direction] of entries) {
          const diff = compareForSort(getPath(a, path), getPath(b, path));
          if (diff !== 0) return diff * direction;
        }
        return 0;
      });
    }
    if (this.skipCount) result = result.slice(this.skipCount);
    if (this.limitCount) result = result.slice(0, this.limitCount);
    return result;
  }
}

export interface InMemoryWorkflowDefinitionModel {
  find(filter: Filter): InMemoryQuery<Doc[]>;
  findOne(filter: Filter): InMemoryQuery<Doc | null>;
  create(fields: Doc): Promise<{ toObject(): Doc }>;
  findOneAndUpdate(filter: Filter, update: { $set: Doc }, options?: { new?: boolean }): InMemoryQuery<Doc | null>;
  updateMany(filter: Filter, update: { $set: Doc }): Promise<{ matchedCount: number; modifiedCount: number }>;
  /** Every stored document, for assertions. */
  all(): Doc[];
}

export const createInMemoryWorkflowDefinitionModel = (): InMemoryWorkflowDefinitionModel => {
  let documents: Doc[] = [];

  const assertUnique = (candidate: Doc) => {
    const clash = documents.find(
      (doc) =>
        String(doc._id) !== String(candidate._id) &&
        sameScalar(doc.nameSpace, candidate.nameSpace) &&
        sameScalar(doc.name, candidate.name) &&
        sameScalar(doc.version, candidate.version),
    );
    if (clash) {
      throw Object.assign(
        new Error(
          `E11000 duplicate key error collection: reactory_workflow_definitions index: nameSpace_1_name_1_version_1`,
        ),
        { code: 11000 },
      );
    }
  };

  const applySet = (doc: Doc, update: { $set: Doc }): Doc => {
    const keys = Object.keys(update);
    if (keys.some((key) => key !== '$set')) {
      throw new Error(`In-memory WorkflowDefinition model: unsupported update ${keys.join(', ')}`);
    }
    const next = hydrate({ ...doc, ...update.$set });
    assertUnique(next);
    return next;
  };

  return {
    find: (filter) => {
      const query: InMemoryQuery<Doc[]> = new InMemoryQuery<Doc[]>(() =>
        query.page(documents.filter((doc) => matches(doc, filter))).map(copy),
      );
      return query;
    },

    findOne: (filter) => {
      const query: InMemoryQuery<Doc | null> = new InMemoryQuery<Doc | null>(() => {
        const [first] = query.page(documents.filter((doc) => matches(doc, filter)));
        return first ? copy(first) : null;
      });
      return query;
    },

    create: async (fields) => {
      const doc = hydrate(fields);
      assertUnique(doc);
      documents.push(doc);
      return { toObject: () => copy(doc) };
    },

    findOneAndUpdate: (filter, update, options = {}) =>
      new InMemoryQuery<Doc | null>(() => {
        const index = documents.findIndex((doc) => matches(doc, filter));
        if (index < 0) return null;
        const before = documents[index];
        const after = applySet(before, update);
        documents = documents.map((doc, position) => (position === index ? after : doc));
        return copy(options.new ? after : before);
      }),

    updateMany: async (filter, update) => {
      const targets = documents.filter((doc) => matches(doc, filter));
      const updated = new Map(targets.map((doc) => [String(doc._id), applySet(doc, update)]));
      documents = documents.map((doc) => updated.get(String(doc._id)) || doc);
      return { matchedCount: targets.length, modifiedCount: targets.length };
    },

    all: () => documents.map(copy),
  };
};
