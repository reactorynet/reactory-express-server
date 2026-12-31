/**
 * An in-memory stand-in for the `ReactorUserSecret` Mongoose model.
 *
 * The wallet tests (data layer, service, resolver) all need the same store, and
 * none of them needs a database: the fake implements exactly the four calls the
 * service makes - find, findOne, create, updateOne - over an array of records.
 * Documents have a `save()` that resolves to themselves, like a Mongoose
 * document.
 */

let records: any[] = [];
let counter = 0;

const KEY_PATHS = ['user', 'key'];

const matches = (record: any, filter: any): boolean => {
  if (!filter || typeof filter !== 'object') return true;
  return Object.keys(filter).every((field) => String(record[field]) === String(filter[field]));
};

const makeRecord = (doc: any): any => {
  const record: any = {
    _id: `secret-${++counter}`,
    host: null,
    meta: {},
    createdAt: new Date('2026-12-31T00:00:00.000Z'),
    rotatedAt: null,
    lastUsedAt: null,
    revokedAt: null,
    ...doc,
  };
  record.save = jest.fn(async () => record);
  return record;
};

export const secretStore = {
  /** Every record the store holds, in insertion order. */
  all(): any[] {
    return records;
  },
  reset(): void {
    records = [];
    counter = 0;
  },
  find(filter: any): any[] {
    return records.filter((record) => matches(record, filter));
  },
  findOne(filter: any): any | null {
    return records.find((record) => matches(record, filter)) ?? null;
  },
  create(doc: any): any {
    const duplicate = records.some((record) => KEY_PATHS.every((field) => String(record[field]) === String(doc[field])));
    if (duplicate) {
      const error: any = new Error('E11000 duplicate key error');
      error.code = 11000;
      throw error;
    }
    const record = makeRecord(doc);
    records.push(record);
    return record;
  },
  updateOne(filter: any, update: any): void {
    const found = records.find((record) => matches(record, filter));
    if (found && update && update.$set) Object.assign(found, update.$set);
  },
};

/**
 * The module object that replaces `@reactory/server-modules/reactory-core/models`
 * in these tests. Use it from a `jest.mock` factory:
 *
 *   jest.mock('@reactory/server-modules/reactory-core/models', () =>
 *     require('./support/secretModelHarness').secretModelModule());
 */
export const secretModelModule = () => ({
  __esModule: true,
  ReactorUserSecret: {
    find: jest.fn(async (filter: any) => secretStore.find(filter)),
    findOne: jest.fn(async (filter: any) => secretStore.findOne(filter)),
    create: jest.fn(async (doc: any) => secretStore.create(doc)),
    updateOne: jest.fn(async (filter: any, update: any) => {
      secretStore.updateOne(filter, update);
      return { acknowledged: true };
    }),
  },
});
