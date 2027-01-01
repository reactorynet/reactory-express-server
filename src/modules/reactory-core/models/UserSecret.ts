import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

/**
 * One secret in a user's keychain (WP-11, design decision D4).
 *
 * Secrets live in their own collection, `reactory_user_keychain_secrets`, not in
 * `user.authentications`. A secret belongs to one user in one Reactory client
 * and is unique on `userId`, `clientId` and `name`.
 *
 * The keychain and the secret wallet (`ReactorUserSecret`) are separate stores
 * with separate collections: each has its own fields and its own unique index,
 * and the rotation script walks keychain records only.
 *
 * The value is stored only as the record written by `security/secretCrypto`:
 * `ciphertext`, `kid` (the keyring entry it was written under) and `salt`. The
 * record is bound to `[userId, clientId, name]` as additional authenticated
 * data, so a record copied to another user, another client or another name
 * does not decrypt.
 *
 * `ciphertext` and `salt` are excluded from queries unless selected with
 * `+ciphertext +salt`, and `toJSON` / `toObject` drop them, so metadata reads
 * cannot carry them by accident. `kid` stays readable: it names a key, not a
 * value, and the rotation script queries it.
 *
 * `UserKeychainService` (`services/Keychain/`) is the only writer, apart from
 * the rotation script (`scripts/ops/rotate-user-secrets.ts`), which replaces
 * the three crypto fields of records not under the active key.
 */

/** Fields that hold the encrypted value. Never returned by metadata reads. */
export const USER_SECRET_CRYPTO_FIELDS = ['ciphertext', 'salt'] as const;

export interface IUserSecret {
  userId: mongoose.Types.ObjectId;
  clientId: mongoose.Types.ObjectId;
  name: string;
  description?: string | null;
  /** `v1:<iv>:<tag>:<data>`, from `secretCrypto.encryptSecret`. */
  ciphertext: string;
  /** Keyring id the record was written under. */
  kid: string;
  /** Base64 scrypt salt. */
  salt: string;
  createdAt: Date;
  updatedAt: Date;
  /** Set by every successful `resolve`. Null until first used. */
  lastUsedAt?: Date | null;
}

export type IUserSecretDocument = mongoose.Document & IUserSecret;

const stripCryptoFields = (_doc: unknown, ret: Record<string, unknown>) => {
  USER_SECRET_CRYPTO_FIELDS.forEach((field) => {
    delete ret[field];
  });
  return ret;
};

const UserSecretSchema = new mongoose.Schema<IUserSecretDocument>(
  {
    userId: { type: ObjectId, ref: 'User', required: true },
    clientId: { type: ObjectId, ref: 'ReactoryClient', required: true },
    name: { type: String, required: true },
    description: { type: String, default: null },
    ciphertext: { type: String, required: true, select: false },
    kid: { type: String, required: true },
    salt: { type: String, required: true, select: false },
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() },
    lastUsedAt: { type: Date, default: null },
  },
  {
    toJSON: { transform: stripCryptoFields },
    toObject: { transform: stripCryptoFields },
  },
);

/** One secret per name in a user's keychain for a client. */
UserSecretSchema.index({ userId: 1, clientId: 1, name: 1 }, { unique: true });

/** The rotation script looks for records not under the active key. */
UserSecretSchema.index({ kid: 1 });

const UserSecretModel = mongoose.model<IUserSecretDocument>(
  'UserSecret',
  UserSecretSchema,
  'reactory_user_keychain_secrets',
);

export default UserSecretModel;
