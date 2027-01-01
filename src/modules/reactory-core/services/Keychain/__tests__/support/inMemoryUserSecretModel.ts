/**
 * An in-memory stand-in for the `UserSecret` model, for unit tests.
 *
 * It implements only what `UserKeychainService` and `rotateUserSecrets` call:
 * `find` and `findOne` (with `select`, `sort`, `limit`, `lean`), `create`,
 * `findOneAndUpdate`, `findOneAndDelete` and `updateOne` with `$set`. Filters
 * support equality and `$gt`. Anything else throws, so the fake cannot drift
 * silently from what the code does.
 *
 * Documents are cast and validated by the real Mongoose model. Like MongoDB
 * with this schema, reads leave out `ciphertext` and `salt` unless they are
 * selected with `+ciphertext +salt`, and the unique index on `userId`,
 * `clientId` and `name` is enforced with a duplicate-key error (code 11000).
 * `UserKeychainService.mongo.test.ts` runs the same scenarios against MongoDB.
 */
import mongoose from 'mongoose';
import UserSecret, { USER_SECRET_CRYPTO_FIELDS } from '../../../../models/UserSecret';

type Doc = Record<string, any>;
type Filter = Record<string, any>;

const isOperatorObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof mongoose.Types.ObjectId) &&
  Object.keys(value as object).every((key) => key.startsWith('$'));

const sameScalar = (a: unknown, b: unknown): boolean => {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  return String(a) === String(b);
};

const compare = (a: unknown, b: unknown): number => {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

const matchesValue = (actual: unknown, expected: unknown): boolean => {
  if (isOperatorObject(expected)) {
    return Object.entries(expected).every(([operator, operand]) => {
      switch (operator) {
        case '$gt':
          return actual !== null && actual !== undefined && compare(actual, operand) > 0;
        default:
          throw new Error(`In-memory UserSecret model: unsupported operator ${operator}`);
      }
    });
  }
  return sameScalar(actual, expected);
};

const matches = (doc: Doc, filter: Filter): boolean =>
  Object.entries(filter).every(([path, expected]) => matchesValue(doc[path], expected));

/** Cast and validate through the real model; keep every field. */
const hydrate = (fields: Doc): Doc => {
  const document = new UserSecret(fields);
  const error = document.validateSync();
  if (error) throw error;
  return document.toObject({ transform: false });
};

const project = (doc: Doc, withCrypto: boolean): Doc => {
  const copy = new UserSecret(doc).toObject({ transform: false });
  if (!withCrypto) USER_SECRET_CRYPTO_FIELDS.forEach((field) => delete copy[field]);
  return copy;
};

class InMemoryQuery<T> implements PromiseLike<T> {
  withCrypto = false;
  private sortSpec: Record<string, 1 | -1> | null = null;
  private limitCount = 0;

  constructor(private readonly run: (query: InMemoryQuery<T>) => T) {}

  select(fields: string): this {
    const tokens = fields.split(/\s+/).filter(Boolean);
    const unsupported = tokens.filter((token) => token !== '+ciphertext' && token !== '+salt');
    if (unsupported.length > 0) {
      throw new Error(`In-memory UserSecret model: unsupported select ${unsupported.join(' ')}`);
    }
    this.withCrypto = tokens.length > 0;
    return this;
  }

  sort(spec: Record<string, 1 | -1>): this {
    this.sortSpec = spec;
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

  page(docs: Doc[]): Doc[] {
    let result = [...docs];
    if (this.sortSpec) {
      const entries = Object.entries(this.sortSpec);
      result.sort((a, b) => {
        for (const [path, direction] of entries) {
          const diff = compare(a[path], b[path]);
          if (diff !== 0) return diff * direction;
        }
        return 0;
      });
    }
    if (this.limitCount) result = result.slice(0, this.limitCount);
    return result;
  }
}

export interface InMemoryUserSecretModel {
  find(filter: Filter): InMemoryQuery<Doc[]>;
  findOne(filter: Filter): InMemoryQuery<Doc | null>;
  create(fields: Doc): Promise<{ toObject(): Doc }>;
  findOneAndUpdate(filter: Filter, update: { $set: Doc }, options?: { new?: boolean }): InMemoryQuery<Doc | null>;
  findOneAndDelete(filter: Filter): InMemoryQuery<Doc | null>;
  updateOne(filter: Filter, update: { $set: Doc }): Promise<{ matchedCount: number; modifiedCount: number }>;
  /** Every stored document, crypto fields included, for assertions. */
  all(): Doc[];
  /** Overwrite fields of one document directly, as a database edit would. */
  edit(id: unknown, fields: Doc): void;
}

export const createInMemoryUserSecretModel = (): InMemoryUserSecretModel => {
  let documents: Doc[] = [];

  const assertUnique = (candidate: Doc) => {
    const clash = documents.find(
      (doc) =>
        String(doc._id) !== String(candidate._id) &&
        sameScalar(doc.userId, candidate.userId) &&
        sameScalar(doc.clientId, candidate.clientId) &&
        sameScalar(doc.name, candidate.name),
    );
    if (clash) {
      throw Object.assign(
        new Error('E11000 duplicate key error collection: reactory_user_keychain_secrets index: userId_1_clientId_1_name_1'),
        { code: 11000 },
      );
    }
  };

  const applySet = (doc: Doc, update: { $set: Doc }): Doc => {
    const keys = Object.keys(update);
    if (keys.some((key) => key !== '$set')) {
      throw new Error(`In-memory UserSecret model: unsupported update ${keys.join(', ')}`);
    }
    const next = hydrate({ ...doc, ...update.$set });
    assertUnique(next);
    return next;
  };

  return {
    find: (filter) => {
      const query: InMemoryQuery<Doc[]> = new InMemoryQuery<Doc[]>(() =>
        query.page(documents.filter((doc) => matches(doc, filter))).map((doc) => project(doc, query.withCrypto)),
      );
      return query;
    },

    findOne: (filter) => {
      const query: InMemoryQuery<Doc | null> = new InMemoryQuery<Doc | null>(() => {
        const [first] = query.page(documents.filter((doc) => matches(doc, filter)));
        return first ? project(first, query.withCrypto) : null;
      });
      return query;
    },

    create: async (fields) => {
      const doc = hydrate(fields);
      assertUnique(doc);
      documents.push(doc);
      // A created Mongoose document's toObject() applies the schema transform.
      return { toObject: () => project(doc, false) };
    },

    findOneAndUpdate: (filter, update, options = {}) =>
      new InMemoryQuery<Doc | null>(() => {
        const index = documents.findIndex((doc) => matches(doc, filter));
        if (index < 0) return null;
        const before = documents[index];
        const after = applySet(before, update);
        documents = documents.map((doc, position) => (position === index ? after : doc));
        return project(options.new ? after : before, false);
      }),

    findOneAndDelete: (filter) =>
      new InMemoryQuery<Doc | null>(() => {
        const index = documents.findIndex((doc) => matches(doc, filter));
        if (index < 0) return null;
        const [removed] = documents.splice(index, 1);
        return project(removed, false);
      }),

    updateOne: async (filter, update) => {
      const index = documents.findIndex((doc) => matches(doc, filter));
      if (index < 0) return { matchedCount: 0, modifiedCount: 0 };
      const after = applySet(documents[index], update);
      documents = documents.map((doc, position) => (position === index ? after : doc));
      return { matchedCount: 1, modifiedCount: 1 };
    },

    all: () => documents.map((doc) => project(doc, true)),

    edit: (id, fields) => {
      const index = documents.findIndex((doc) => String(doc._id) === String(id));
      if (index < 0) throw new Error(`In-memory UserSecret model: no document ${String(id)}`);
      const after = hydrate({ ...documents[index], ...fields });
      assertUnique(after);
      documents[index] = after;
    },
  };
};
