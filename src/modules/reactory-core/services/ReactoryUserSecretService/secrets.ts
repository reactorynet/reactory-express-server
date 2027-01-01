import { ReactorUserSecret } from '@reactory/server-modules/reactory-core/models';
import {
  CredentialKeyMissingError,
  decryptCredential,
  encryptCredential,
} from '@reactory/server-modules/reactory-core/utils/credentialEncryption';
import {
  isReactorySecretKind,
  isValidSecretKey,
  ReactoryUserSecretErrorCode,
  ReactoryUserSecretInput,
  ReactoryUserSecretMetadata,
  ReactoryUserSecretOutcome,
  ReactoryUserSecretRecord,
} from '../../types/UserSecret';

/**
 * The wallet at rest (WP-05): store, list, rotate, revoke and resolve.
 *
 * These functions take the owner's id and never decide who may call them - the
 * service (see `index.ts`) does that, with the context. They never accept a
 * caller-supplied owner: `userId` is always the id the service resolved.
 *
 * Nothing here returns a ciphertext, and only `resolveSecretForUse` returns a
 * plaintext - into server memory, for server code.
 */

/** Raised when a wallet call cannot be carried out. `code` says why. */
export class ReactorySecretError extends Error {
  readonly code: ReactoryUserSecretErrorCode;

  constructor(code: ReactoryUserSecretErrorCode, message: string) {
    super(message);
    this.name = 'ReactorySecretError';
    this.code = code;
  }
}

/** What a caller is told when the server has no key to encrypt with. */
export const ENCRYPTION_NOT_CONFIGURED_MESSAGE =
  'The server is not configured to store secrets: REACTORY_CREDENTIAL_KEY is not set. ' +
  'An administrator must set it before a secret can be saved or used.';

const refused = (
  code: ReactoryUserSecretErrorCode,
  message: string,
): ReactoryUserSecretOutcome => ({ success: false, code, message });

const KEY_RULE_MESSAGE =
  'A key must start with a letter or digit and contain only letters, digits, ".", "-", "_" or ":" (at most 64 characters)';

/** A host is stored lowercase without surrounding space; empty means "no host". */
const normaliseHost = (host?: string | null): string | null => {
  if (typeof host !== 'string') return null;
  const trimmed = host.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Metadata for a stored record. Explicit on purpose: a field added to the model
 * later does not silently join a read path.
 */
export const toMetadata = (record: Partial<ReactoryUserSecretRecord>): ReactoryUserSecretMetadata => ({
  key: record?.key as string,
  label: record?.label as string,
  kind: record?.kind as ReactoryUserSecretMetadata['kind'],
  host: record?.host ?? null,
  createdAt: record?.createdAt ?? null,
  rotatedAt: record?.rotatedAt ?? null,
  lastUsedAt: record?.lastUsedAt ?? null,
  revokedAt: record?.revokedAt ?? null,
  revoked: Boolean(record?.revokedAt),
});

/** Turns a missing encryption key into the wallet's own configuration code. */
const encryptionFailure = (error: unknown): ReactoryUserSecretOutcome => {
  if (error instanceof CredentialKeyMissingError) {
    return refused('ENCRYPTION_NOT_CONFIGURED', ENCRYPTION_NOT_CONFIGURED_MESSAGE);
  }
  throw error;
};

/** The user's secrets, metadata only. */
export const listSecrets = async (userId: string): Promise<ReactoryUserSecretMetadata[]> => {
  const records = await ReactorUserSecret.find({ user: userId });
  const rows: Partial<ReactoryUserSecretRecord>[] = Array.isArray(records) ? (records as any) : [];
  return rows
    .slice()
    .sort((left, right) => String(left?.key ?? '').localeCompare(String(right?.key ?? '')))
    .map(toMetadata);
};

/** Stores `encryptCredential(secret)` under a key the user has not used yet. */
export const createSecret = async (
  userId: string,
  input: ReactoryUserSecretInput,
): Promise<ReactoryUserSecretOutcome> => {
  const { key, label, kind, secret, host, meta } = (input ?? {}) as Partial<ReactoryUserSecretInput>;

  if (!isValidSecretKey(key)) return refused('INVALID_KEY', KEY_RULE_MESSAGE);
  if (!isReactorySecretKind(kind)) return refused('INVALID_KIND', 'Choose one of the credential kinds.');
  if (typeof label !== 'string' || label.trim().length === 0) {
    return refused('INVALID_LABEL', 'Give the secret a label, so you recognise it in the list.');
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    return refused('INVALID_SECRET', 'Enter the value of the secret.');
  }

  const existing = await ReactorUserSecret.findOne({ user: userId, key });
  if (existing) {
    return refused(
      'KEY_TAKEN',
      existing.revokedAt
        ? `The key "${key}" belongs to a revoked secret. The revoked entry is kept for the audit trail, so choose another key.`
        : `You already have a secret named "${key}". Rotate it instead, or choose another key.`,
    );
  }

  let ciphertext: string;
  try {
    ciphertext = encryptCredential(secret);
  } catch (error) {
    return encryptionFailure(error);
  }

  try {
    const record = await ReactorUserSecret.create({
      user: userId,
      key,
      label: label.trim(),
      kind,
      host: normaliseHost(host),
      ciphertext,
      meta: meta ?? {},
    });
    return {
      success: true,
      secret: toMetadata(record as unknown as ReactoryUserSecretRecord),
      changed: true,
      message: `Saved the secret "${key}".`,
    };
  } catch (error: any) {
    // A concurrent create on the same key loses the unique index (user, key).
    if (error && error.code === 11000) {
      return refused('KEY_TAKEN', `You already have a secret named "${key}". Rotate it instead, or choose another key.`);
    }
    throw error;
  }
};

/** Replaces the stored value and bumps `rotatedAt`. */
export const rotateSecret = async (
  userId: string,
  key: string,
  secret: string,
): Promise<ReactoryUserSecretOutcome> => {
  if (!isValidSecretKey(key)) return refused('INVALID_KEY', KEY_RULE_MESSAGE);
  if (typeof secret !== 'string' || secret.length === 0) {
    return refused('INVALID_SECRET', 'Enter the new value of the secret.');
  }

  const record: any = await ReactorUserSecret.findOne({ user: userId, key });
  if (!record) return refused('NOT_FOUND', `You have no secret named "${key}".`);
  if (record.revokedAt) {
    return refused(
      'REVOKED',
      `The secret "${key}" was revoked and can no longer be used. Add a new secret with a different key.`,
    );
  }

  let ciphertext: string;
  try {
    ciphertext = encryptCredential(secret);
  } catch (error) {
    return encryptionFailure(error);
  }

  record.ciphertext = ciphertext;
  record.rotatedAt = new Date();
  await record.save();

  return {
    success: true,
    secret: toMetadata(record),
    changed: true,
    message: `Replaced the value of "${key}".`,
  };
};

/** Soft revoke: the row stays, marked with `revokedAt`. */
export const revokeSecret = async (userId: string, key: string): Promise<ReactoryUserSecretOutcome> => {
  if (!isValidSecretKey(key)) return refused('INVALID_KEY', KEY_RULE_MESSAGE);

  const record: any = await ReactorUserSecret.findOne({ user: userId, key });
  if (!record) return refused('NOT_FOUND', `You have no secret named "${key}".`);

  if (record.revokedAt) {
    return {
      success: true,
      secret: toMetadata(record),
      changed: false,
      message: `The secret "${key}" was already revoked.`,
    };
  }

  record.revokedAt = new Date();
  await record.save();

  return {
    success: true,
    secret: toMetadata(record),
    changed: true,
    message: `Revoked "${key}". The entry stays listed as revoked.`,
  };
};

/**
 * Records that the secret was used, so the list can show it. A timestamp must
 * never break the operation the secret was needed for, so a failure is ignored.
 */
const touchLastUsed = async (record: any): Promise<void> => {
  try {
    const at = new Date();
    await ReactorUserSecret.updateOne({ _id: record._id }, { $set: { lastUsedAt: at } });
    record.lastUsedAt = at;
  } catch {
    // ignored on purpose - see above
  }
};

/**
 * The plaintext of an active secret, for server code (the git runner in WP-07).
 *
 * Internal only: this is not a GraphQL field and the resolver never reaches it.
 * A revoked secret is refused, and so is a missing one.
 */
export const resolveSecretForUse = async (userId: string, key: string): Promise<string> => {
  if (!isValidSecretKey(key)) throw new ReactorySecretError('INVALID_KEY', KEY_RULE_MESSAGE);

  const record: any = await ReactorUserSecret.findOne({ user: userId, key });
  if (!record) throw new ReactorySecretError('NOT_FOUND', `No secret named "${key}" for this user.`);
  if (record.revokedAt) {
    throw new ReactorySecretError(
      'REVOKED',
      `The secret "${key}" was revoked on ${new Date(record.revokedAt).toISOString()} and can no longer be used.`,
    );
  }
  if (typeof record.ciphertext !== 'string' || record.ciphertext.length === 0) {
    throw new ReactorySecretError('NOT_FOUND', `The secret "${key}" has no stored value.`);
  }

  let plaintext: string;
  try {
    plaintext = decryptCredential(record.ciphertext);
  } catch (error) {
    if (error instanceof CredentialKeyMissingError) {
      throw new ReactorySecretError('ENCRYPTION_NOT_CONFIGURED', ENCRYPTION_NOT_CONFIGURED_MESSAGE);
    }
    throw error;
  }

  await touchLastUsed(record);
  return plaintext;
};
