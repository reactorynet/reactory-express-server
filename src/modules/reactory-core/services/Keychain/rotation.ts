/**
 * Re-encrypt keychain records that are not under the active key.
 *
 * Used by `scripts/ops/rotate-user-secrets.ts` (run through
 * `bin/rotate-user-secrets.sh`); see "Re-encrypting stored secrets" in
 * `docs/ENVIRONMENT_CONFIGURATION.md`.
 *
 * Walks `reactory_user_keychain_secrets` in `_id` order, in batches. For each record
 * that `needsRotation` reports, it decrypts with the record's own key and
 * encrypts again under the active key (`reencrypt`), with the same
 * authenticated data the service uses. The write is conditional on the record
 * still holding the ciphertext that was read, so a value the user replaced in
 * the meantime is never overwritten with the old one. `updatedAt` and
 * `lastUsedAt` are left alone: the value did not change.
 *
 * A dry run (the default) decrypts each candidate to prove it can be rotated
 * and writes nothing. Output never contains a value, a ciphertext or a key.
 *
 * Relative imports only: the script runs under plain ts-node.
 */
import {
  decryptSecret,
  needsRotation,
  reencrypt,
  SecretCryptoError,
  SecretKeyring,
  SecretRecord,
} from '../../../../security/secretCrypto';
import { userSecretAad } from './aad';

/** The part of the `UserSecret` model rotation uses. */
export interface RotationModel {
  find(filter: Record<string, unknown>): {
    select(fields: string): any;
  };
  updateOne(
    filter: Record<string, unknown>,
    update: { $set: Record<string, unknown> },
  ): Promise<{ modifiedCount?: number; nModified?: number }>;
}

export interface IRotateUserSecretsOptions {
  model: RotationModel;
  keyring: SecretKeyring;
  /** Write the re-encrypted records. Default false: report only. */
  apply?: boolean;
  /** Records read per query. Default 100. */
  batchSize?: number;
  /** Progress lines. Never given a value. */
  log?: (line: string) => void;
}

export interface IRotationFailure {
  id: string;
  userId: string;
  clientId: string;
  name: string;
  kid: string;
  code: string;
}

export interface IRotateUserSecretsResult {
  apply: boolean;
  activeKid: string;
  /** Records read. */
  scanned: number;
  /** Already under the active key. */
  current: number;
  /** Re-encrypted (apply) or able to be (dry run). */
  rotated: number;
  /** Changed or deleted between read and write; left as they are. */
  skipped: number;
  /** Could not be decrypted with the configured keyring. */
  failed: IRotationFailure[];
  /** Records read, by the key id they were under. */
  byKid: Record<string, number>;
}

interface RotationRow extends SecretRecord {
  _id: unknown;
  userId: unknown;
  clientId: unknown;
  name: string;
}

const DEFAULT_BATCH_SIZE = 100;

export const rotateUserSecrets = async (options: IRotateUserSecretsOptions): Promise<IRotateUserSecretsResult> => {
  const { model, keyring } = options;
  const apply = options.apply === true;
  const batchSize = options.batchSize && options.batchSize > 0 ? Math.floor(options.batchSize) : DEFAULT_BATCH_SIZE;
  const log = options.log || (() => undefined);

  const result: IRotateUserSecretsResult = {
    apply,
    activeKid: keyring.activeKid,
    scanned: 0,
    current: 0,
    rotated: 0,
    skipped: 0,
    failed: [],
    byKid: {},
  };

  let lastId: unknown = null;
  for (;;) {
    const filter = lastId === null ? {} : { _id: { $gt: lastId } };
    const batch: RotationRow[] = await model
      .find(filter)
      .select('+ciphertext +salt')
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();
    if (!batch || batch.length === 0) break;
    lastId = batch[batch.length - 1]._id;

    for (const row of batch) {
      result.scanned += 1;
      result.byKid[row.kid] = (result.byKid[row.kid] || 0) + 1;
      const record: SecretRecord = { ciphertext: row.ciphertext, kid: row.kid, salt: row.salt };
      const ids = { id: String(row._id), userId: String(row.userId), clientId: String(row.clientId), name: row.name };
      const aad = userSecretAad(ids.userId, ids.clientId, row.name);

      try {
        if (!needsRotation(record, keyring)) {
          result.current += 1;
          continue;
        }
        if (!apply) {
          await decryptSecret(record, aad, keyring);
          result.rotated += 1;
          log(`would rotate ${ids.id} (${ids.name}) from ${row.kid} to ${keyring.activeKid}`);
          continue;
        }
        const next = await reencrypt(record, aad, keyring);
        const written = await model.updateOne(
          { _id: row._id, ciphertext: row.ciphertext, kid: row.kid, salt: row.salt },
          { $set: { ciphertext: next.ciphertext, kid: next.kid, salt: next.salt } },
        );
        if ((written.modifiedCount ?? written.nModified ?? 0) > 0) {
          result.rotated += 1;
          log(`rotated ${ids.id} (${ids.name}) from ${row.kid} to ${next.kid}`);
        } else {
          result.skipped += 1;
          log(`skipped ${ids.id} (${ids.name}): changed since it was read`);
        }
      } catch (error) {
        const code = error instanceof SecretCryptoError ? error.code : 'ERROR';
        if (code === 'KEYRING_MISSING' || code === 'KEYRING_INVALID') throw error;
        result.failed.push({ ...ids, kid: row.kid, code });
        log(`failed ${ids.id} (${ids.name}) under ${row.kid}: ${code}`);
      }
    }
    if (batch.length < batchSize) break;
  }

  return result;
};
