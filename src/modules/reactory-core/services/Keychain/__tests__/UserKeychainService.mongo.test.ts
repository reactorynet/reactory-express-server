/**
 * WP-11: the keychain against a real MongoDB.
 *
 * The same scenarios as `UserKeychainService.test.ts`, run on a live database.
 * This is where MongoDB itself enforces the unique index and the `select: false`
 * crypto fields, and where the in-memory model used by the unit pass is shown
 * to agree with MongoDB on every query the keychain and the rotation make.
 *
 * Needs a live MongoDB, so it is listed in `test/integrationSuites.js` and runs
 * from `jest.integration.config.ts`, never in the unit pass. It connects to
 * `USER_KEYCHAIN_MONGO_URI`, or else `MONGOOSE`. It creates the model's indexes
 * on `reactory_user_keychain_secrets` (as server startup does) and writes documents for
 * two user ids generated for the run, with keys generated for the run. It
 * deletes only documents with those user ids and never drops anything.
 *
 * The rotation scenarios walk the whole collection. Records that belong to
 * anyone else cannot be decrypted with the run's keys, so they are reported
 * as failures and never written.
 *
 * Run:
 *   USER_KEYCHAIN_MONGO_URI=mongodb://127.0.0.1:27017/reactory-test \
 *     npx jest --config jest.integration.config.ts --runInBand --forceExit \
 *     --testPathPattern "services/Keychain/__tests__/UserKeychainService.mongo"
 */
import mongoose from 'mongoose';
import UserSecret, { IUserSecretDocument } from '../../../models/UserSecret';
import { describeUserKeychain, KeychainScope } from './support/keychainScenarios';

jest.setTimeout(60_000);

let connection: mongoose.Connection;
let model: mongoose.Model<IUserSecretDocument>;

const scoped = (scope: KeychainScope) => ({
  userId: { $in: scope.userIds.map((id) => new mongoose.Types.ObjectId(id)) },
});

const seen = new Set<string>();

beforeAll(async () => {
  const uri = process.env.USER_KEYCHAIN_MONGO_URI || process.env.MONGOOSE;
  if (!uri) {
    throw new Error('Set USER_KEYCHAIN_MONGO_URI (or MONGOOSE) to a MongoDB this suite may write to.');
  }
  connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10_000 }).asPromise();
  model = connection.model<IUserSecretDocument>('UserSecret', UserSecret.schema, UserSecret.collection.collectionName);
  await model.createIndexes();
});

afterAll(async () => {
  if (model && seen.size > 0) {
    await model.deleteMany({ userId: { $in: [...seen].map((id) => new mongoose.Types.ObjectId(id)) } });
  }
  if (connection) await connection.close();
});

describeUserKeychain('UserKeychainService (MongoDB)', () => ({
  model,
  reset: async (scope) => {
    scope.userIds.forEach((id) => seen.add(id));
    await model.deleteMany(scoped(scope));
  },
  documents: async (scope) => model.find(scoped(scope)).select('+ciphertext +salt').sort({ _id: 1 }).lean(),
  edit: async (id, fields) => {
    await model.updateOne({ _id: id }, { $set: fields });
  },
}));
