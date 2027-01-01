import type { IFeatureFlagCatalogueModel } from '../../FeatureFlagCatalogueService';

/**
 * An in-memory stand-in for the `ReactoryFeatureFlag` mongoose model.
 *
 * The seeder is verified against a real MongoDB as well (see the ticket's
 * verification), but the unit pass has no database. This fake implements
 * exactly the two operations the seeder uses — an upsert-by-filter
 * `bulkWrite` and a `$nor` `deleteMany` — so a seed run can be observed end to
 * end here.
 */

type StoredFeatureFlag = Record<string, unknown>;

interface IUpdateOne {
  updateOne: {
    filter: Record<string, unknown>;
    update: { $set: StoredFeatureFlag };
    upsert?: boolean;
  };
}

const matches = (doc: StoredFeatureFlag, filter: Record<string, unknown>): boolean =>
  Object.entries(filter).every(([key, value]) => doc[key] === value);

export interface IInMemoryFeatureFlagStore {
  docs: StoredFeatureFlag[];
  reset(): void;
  keys(): string[];
}

export const inMemoryFeatureFlagStore: IInMemoryFeatureFlagStore = {
  docs: [],
  reset(): void {
    inMemoryFeatureFlagStore.docs.length = 0;
  },
  keys(): string[] {
    return inMemoryFeatureFlagStore.docs
      .map((doc) => `${String(doc.nameSpace)}.${String(doc.name)}@${String(doc.version)}`)
      .sort();
  },
};

export const inMemoryFeatureFlagModel: IFeatureFlagCatalogueModel = {
  async bulkWrite(operations: unknown[]) {
    let upsertedCount = 0;
    let matchedCount = 0;
    for (const operation of operations as IUpdateOne[]) {
      const { filter, update, upsert } = operation.updateOne;
      const existing = inMemoryFeatureFlagStore.docs.find((doc) => matches(doc, filter));
      if (existing) {
        Object.assign(existing, update.$set);
        matchedCount += 1;
        continue;
      }
      if (upsert === true) {
        inMemoryFeatureFlagStore.docs.push({ ...filter, ...update.$set });
        upsertedCount += 1;
      }
    }
    return { upsertedCount, matchedCount, modifiedCount: matchedCount };
  },
  async deleteMany(filter: Record<string, unknown>) {
    const before = inMemoryFeatureFlagStore.docs.length;
    const nor = (filter as { $nor?: Record<string, unknown>[] })?.$nor;
    if (Array.isArray(nor) && nor.length > 0) {
      // `$nor: [key, ...]` matches the documents that match NONE of the keys,
      // so the rows a seed keeps are the ones a declared key still names.
      inMemoryFeatureFlagStore.docs = inMemoryFeatureFlagStore.docs.filter(
        (doc) => nor.some((key) => matches(doc, key)),
      );
    } else if (Object.keys(filter ?? {}).length === 0) {
      inMemoryFeatureFlagStore.docs.length = 0;
    }
    return { deletedCount: before - inMemoryFeatureFlagStore.docs.length };
  },
};

export default inMemoryFeatureFlagModel;
