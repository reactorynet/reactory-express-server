import mongoose from 'mongoose';
import { REACTORY_SECRET_KINDS, ReactoryUserSecretRecord } from '../types/UserSecret';
import { redactUserSecret } from '../utils/userCredentialRedaction';

/**
 * A secret a user holds: a git PAT, a provider key, a webhook token (WP-05).
 *
 * Decision B (2026-12-31): the wallet is its own collection. `User.authentications[]`
 * stays the login record and is not used for secrets, so a token never sits in a
 * login/OAuth path and a revoke is visibly different from removing a login.
 *
 * `ciphertext` is `encryptCredential(secret)` - the `enc:` envelope - and is
 * never returned by a read path: the service maps records to metadata, and the
 * `toJSON` transform below drops the field so no serialisation can leak it.
 * The existing `ai-provider:*` entries in `User.authentications[]` are left
 * where they are: no migration, no behaviour change on the provider path.
 */
const { ObjectId, Mixed } = mongoose.Schema.Types;

const ReactorUserSecretSchema = new mongoose.Schema<ReactoryUserSecretRecord>({
  /** Owner. Every query is scoped to it; never taken from an argument. */
  user: { type: ObjectId, ref: 'User', required: true },
  /** Caller-chosen name, unique per user, e.g. 'github-pat'. */
  key: { type: String, required: true },
  /** Human label, e.g. 'GitHub PAT (work)'. */
  label: { type: String, required: true },
  kind: { type: String, enum: REACTORY_SECRET_KINDS, default: 'OTHER', required: true },
  /** Optional, e.g. 'github.com'. Used for the host to credential lookup. */
  host: { type: String, default: null },
  /** encryptCredential(secret). Never plaintext, never returned to a client. */
  ciphertext: { type: String, required: true },
  /** Free-form, server-managed (for example the git scope a credential was used for). */
  meta: { type: Mixed, default: {} },
  createdAt: { type: Date, default: Date.now },
  rotatedAt: { type: Date, default: null },
  lastUsedAt: { type: Date, default: null },
  /** Soft revoke: the row is kept for the audit trail. */
  revokedAt: { type: Date, default: null },
}, { minimize: false });

ReactorUserSecretSchema.index({ user: 1, key: 1 }, { unique: true });
ReactorUserSecretSchema.index({ user: 1, kind: 1 });
ReactorUserSecretSchema.index({ user: 1, host: 1 });

/**
 * Drops `ciphertext` from every serialisation, like the User schema does for
 * `password`/`salt`. `toObject` is left alone: the service reads the ciphertext
 * from the live document to decrypt it for a git operation, and never puts the
 * result through JSON. `.lean()` reads bypass this transform, so they must
 * project the fields they need (the service maps to metadata explicitly).
 */
ReactorUserSecretSchema.set('toJSON', {
  transform: (_doc: unknown, ret: Record<string, any>) => redactUserSecret(ret),
});

const ReactorUserSecretModel = mongoose.model<ReactoryUserSecretRecord>(
  'ReactorUserSecret',
  ReactorUserSecretSchema,
  'reactory_user_secrets',
);

export default ReactorUserSecretModel;
