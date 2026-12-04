/**
 * Encryption for secrets at rest.
 *
 * Generalises `authentication/oauth/token-crypto.ts` and keeps its primitives:
 * AES-256-GCM, a key derived with scrypt from a master key, and a random salt
 * per record. On top of that it adds:
 *
 * - A keyring with key ids. Every record names the key it was written under
 *   (`kid`), so a new key can be introduced and old records moved to it.
 * - Caller-supplied additional authenticated data (`aad`). A record only
 *   decrypts with the same `aad` it was written with, so a ciphertext cannot be
 *   copied to another owner or another secret name.
 *
 * Keyring configuration, in order:
 *
 * 1. `REACTORY_SECRET_KEYS`: comma-separated `kid:key` entries. The first entry
 *    is the active key; new records are always written under it. The others
 *    are kept only to read older records.
 * 2. `REACTORY_CREDENTIAL_KEY`, used only when `REACTORY_SECRET_KEYS` is unset,
 *    as a single key with the id `default`.
 *
 * With neither set, every call throws {@link SecretKeyringMissingError}. No
 * other variable is consulted; in particular `SECRET_SAUCE` is never used.
 *
 * Record format (all fields are strings, safe to store as-is):
 *
 *   { ciphertext: 'v1:<iv>:<tag>:<data>', kid: '<key id>', salt: '<salt>' }
 *
 * where `iv` (12 bytes), `tag` (16 bytes), `data` and `salt` (16 bytes) are
 * standard base64. Nothing in a record is secret on its own.
 *
 * The functions are asynchronous because scrypt runs on the libuv thread pool
 * instead of blocking the event loop. This module stores nothing; persisting
 * records and walking them for rotation belong to the caller.
 */
import crypto from 'crypto';
import { inspect, promisify } from 'util';

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 16;

/** Minimum length of a configured master key, in characters. */
export const MIN_SECRET_KEY_LENGTH = 16;

/** Format version written into every ciphertext. */
export const SECRET_RECORD_VERSION = 'v1';

/** Key id given to `REACTORY_CREDENTIAL_KEY` when it is used as the fallback. */
export const FALLBACK_KEY_ID = 'default';

export const SECRET_KEYS_ENV = 'REACTORY_SECRET_KEYS';
export const CREDENTIAL_KEY_ENV = 'REACTORY_CREDENTIAL_KEY';

/** Domain tag mixed into the authenticated data of every record. */
const AAD_DOMAIN = 'reactory.secret';

const KID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const scryptAsync = promisify(crypto.scrypt) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SecretCryptoErrorCode =
  /** Neither REACTORY_SECRET_KEYS nor REACTORY_CREDENTIAL_KEY is set. */
  | 'KEYRING_MISSING'
  /** A keyring variable is set but cannot be parsed or a key is too short. */
  | 'KEYRING_INVALID'
  /** The record names a key id that is not in the keyring. */
  | 'UNKNOWN_KEY_ID'
  /** The record is not a well-formed `{ ciphertext, kid, salt }`. */
  | 'INVALID_RECORD'
  /** The additional authenticated data is missing or malformed. */
  | 'INVALID_AAD'
  /** The plaintext is not a string. */
  | 'INVALID_PLAINTEXT'
  /** Authentication failed: wrong key, wrong aad, or a modified record. */
  | 'DECRYPT_FAILED';

/**
 * Every error thrown by this module. Messages never contain key material,
 * plaintext or the authenticated data.
 */
export class SecretCryptoError extends Error {
  readonly code: SecretCryptoErrorCode;

  constructor(code: SecretCryptoErrorCode, message: string) {
    super(message);
    this.name = 'SecretCryptoError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when no keyring is configured. Callers must refuse to store secrets. */
export class SecretKeyringMissingError extends SecretCryptoError {
  constructor() {
    super(
      'KEYRING_MISSING',
      `No secret encryption keys are configured. Set ${SECRET_KEYS_ENV} ` +
        `(or ${CREDENTIAL_KEY_ENV} for a single key).`,
    );
    this.name = 'SecretKeyringMissingError';
  }
}

// ---------------------------------------------------------------------------
// Keyring
// ---------------------------------------------------------------------------

export type SecretKeyringSource = typeof SECRET_KEYS_ENV | typeof CREDENTIAL_KEY_ENV;

/**
 * The configured master keys. The key material is held privately; logging or
 * serialising a keyring shows only the key ids.
 */
export class SecretKeyring {
  /** Id of the key new records are written under. */
  readonly activeKid: string;

  /** All key ids, active first, in configuration order. */
  readonly kids: readonly string[];

  /** The variable the keyring was read from. */
  readonly source: SecretKeyringSource;

  private readonly material: Map<string, string>;

  constructor(entries: ReadonlyArray<readonly [string, string]>, source: SecretKeyringSource) {
    if (entries.length === 0) {
      throw new SecretCryptoError('KEYRING_INVALID', `${source} contains no keys.`);
    }
    const material = new Map<string, string>();
    entries.forEach(([kid, key], index) => {
      if (!KID_PATTERN.test(kid)) {
        // Do not echo the value: a mis-ordered entry would put key material here.
        throw new SecretCryptoError(
          'KEYRING_INVALID',
          `${source}: entry ${index + 1} has an invalid key id. Use 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit.`,
        );
      }
      if (material.has(kid)) {
        throw new SecretCryptoError('KEYRING_INVALID', `${source}: key id "${kid}" appears more than once.`);
      }
      if (typeof key !== 'string' || key.length < MIN_SECRET_KEY_LENGTH) {
        throw new SecretCryptoError(
          'KEYRING_INVALID',
          `${source}: the key for "${kid}" is shorter than ${MIN_SECRET_KEY_LENGTH} characters.`,
        );
      }
      material.set(kid, key);
    });
    this.material = material;
    this.kids = Object.freeze(entries.map(([kid]) => kid));
    this.activeKid = this.kids[0];
    this.source = source;
  }

  has(kid: string): boolean {
    return this.material.has(kid);
  }

  /** Master key for `kid`. Throws `UNKNOWN_KEY_ID` when it is not configured. */
  keyFor(kid: string): string {
    const key = this.material.get(kid);
    if (key === undefined) {
      throw new SecretCryptoError(
        'UNKNOWN_KEY_ID',
        `Secret was encrypted with key id "${kid}", which is not in ${this.source}.`,
      );
    }
    return key;
  }

  toJSON(): { activeKid: string; kids: readonly string[]; source: SecretKeyringSource } {
    return { activeKid: this.activeKid, kids: this.kids, source: this.source };
  }

  [inspect.custom](): string {
    return `SecretKeyring ${inspect(this.toJSON())}`;
  }
}

const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === '';

/** Parse a `kid:key,kid:key` list. The first entry becomes the active key. */
export const parseSecretKeys = (value: string, source: SecretKeyringSource = SECRET_KEYS_ENV): SecretKeyring => {
  const entries: Array<[string, string]> = [];
  value.split(',').forEach((raw, index) => {
    const entry = raw.trim();
    if (entry === '') return; // tolerate a trailing comma or blank line
    const separator = entry.indexOf(':');
    if (separator <= 0) {
      throw new SecretCryptoError(
        'KEYRING_INVALID',
        `${source}: entry ${index + 1} is not in the form kid:key.`,
      );
    }
    // Split on the first colon only: keys may contain colons.
    entries.push([entry.slice(0, separator).trim(), entry.slice(separator + 1).trim()]);
  });
  return new SecretKeyring(entries, source);
};

/**
 * Read the keyring from the environment.
 *
 * `REACTORY_SECRET_KEYS` wins when set. Only when it is unset (or blank) is
 * `REACTORY_CREDENTIAL_KEY` used, as a single key with the id `default`.
 */
export const loadSecretKeyring = (env: NodeJS.ProcessEnv = process.env): SecretKeyring => {
  const keys = env[SECRET_KEYS_ENV];
  if (!isBlank(keys)) {
    return parseSecretKeys(keys as string, SECRET_KEYS_ENV);
  }
  const credentialKey = env[CREDENTIAL_KEY_ENV];
  if (!isBlank(credentialKey)) {
    return new SecretKeyring([[FALLBACK_KEY_ID, (credentialKey as string).trim()]], CREDENTIAL_KEY_ENV);
  }
  throw new SecretKeyringMissingError();
};

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** What callers persist. Every field is required to decrypt. */
export interface SecretRecord {
  /** `v1:<iv>:<tag>:<data>`, each part base64. */
  ciphertext: string;
  /** Id of the keyring entry the record was written under. */
  kid: string;
  /** Base64 random salt for the scrypt key derivation. */
  salt: string;
}

/**
 * Additional authenticated data. Pass the values that identify the owner and
 * the secret, for example `[userId, clientId, name]`. Every part must be a
 * non-empty string; parts are encoded unambiguously, so `['a|b', 'c']` and
 * `['a', 'b|c']` are different. A single string is the same as `[string]`.
 */
export type SecretAad = string | readonly string[];

const encodeAad = (aad: SecretAad, kid: string): Buffer => {
  const parts = typeof aad === 'string' ? [aad] : aad;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new SecretCryptoError('INVALID_AAD', 'Additional authenticated data is required.');
  }
  for (const part of parts) {
    if (typeof part !== 'string' || part === '') {
      throw new SecretCryptoError('INVALID_AAD', 'Every part of the additional authenticated data must be a non-empty string.');
    }
  }
  // JSON of a string array is unambiguous. The key id and format version are
  // bound too, so relabelling a record to another kid fails authentication.
  return Buffer.from(JSON.stringify([AAD_DOMAIN, SECRET_RECORD_VERSION, kid, ...parts]), 'utf8');
};

/** Decode base64, rejecting anything that is not the canonical encoding. */
const decodeBase64 = (value: string, field: string, expectedLength?: number): Buffer => {
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value || (expectedLength !== undefined && buffer.length !== expectedLength)) {
    throw new SecretCryptoError('INVALID_RECORD', `Secret record has a malformed ${field}.`);
  }
  return buffer;
};

const assertRecord = (record: SecretRecord): void => {
  if (
    record === null ||
    typeof record !== 'object' ||
    typeof record.ciphertext !== 'string' ||
    typeof record.kid !== 'string' ||
    typeof record.salt !== 'string'
  ) {
    throw new SecretCryptoError('INVALID_RECORD', 'Secret record must have string ciphertext, kid and salt.');
  }
};

const deriveKey = (masterKey: string, salt: Buffer): Promise<Buffer> =>
  scryptAsync(masterKey, salt, KEY_LENGTH);

/**
 * Encrypt `plaintext` under the active key, bound to `aad`.
 * Each call uses a fresh salt and IV, so equal inputs give different records.
 */
export const encryptSecret = async (
  plaintext: string,
  aad: SecretAad,
  keyring: SecretKeyring = loadSecretKeyring(),
): Promise<SecretRecord> => {
  if (typeof plaintext !== 'string') {
    throw new SecretCryptoError('INVALID_PLAINTEXT', 'Secret value must be a string.');
  }
  const kid = keyring.activeKid;
  const additionalData = encodeAad(aad, kid);
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = await deriveKey(keyring.keyFor(kid), salt);

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  cipher.setAAD(additionalData);
  const data = Buffer.concat([
    cipher.update(plaintext, 'utf8') as unknown as Uint8Array,
    cipher.final() as unknown as Uint8Array,
  ]);
  const tag = cipher.getAuthTag();

  return {
    ciphertext: [SECRET_RECORD_VERSION, iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':'),
    kid,
    salt: salt.toString('base64'),
  };
};

/**
 * Decrypt a record with the key named by `record.kid`. Fails with
 * `DECRYPT_FAILED` unless `aad` equals the value used to encrypt it and the
 * record is unmodified.
 */
export const decryptSecret = async (
  record: SecretRecord,
  aad: SecretAad,
  keyring: SecretKeyring = loadSecretKeyring(),
): Promise<string> => {
  assertRecord(record);
  const masterKey = keyring.keyFor(record.kid);
  const additionalData = encodeAad(aad, record.kid);

  const parts = record.ciphertext.split(':');
  if (parts.length !== 4) {
    throw new SecretCryptoError('INVALID_RECORD', 'Secret record has a malformed ciphertext.');
  }
  const [version, ivB64, tagB64, dataB64] = parts;
  if (version !== SECRET_RECORD_VERSION) {
    throw new SecretCryptoError('INVALID_RECORD', `Secret record format "${version}" is not supported.`);
  }
  const iv = decodeBase64(ivB64, 'iv', IV_LENGTH);
  const tag = decodeBase64(tagB64, 'authentication tag', AUTH_TAG_LENGTH);
  const data = decodeBase64(dataB64, 'ciphertext');
  const salt = decodeBase64(record.salt, 'salt', SALT_LENGTH);

  const key = await deriveKey(masterKey, salt);
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAAD(additionalData);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(data) as unknown as Uint8Array,
      decipher.final() as unknown as Uint8Array,
    ]);
    return plaintext.toString('utf8');
  } catch {
    throw new SecretCryptoError(
      'DECRYPT_FAILED',
      'Secret could not be decrypted: the key, the authenticated data or the record does not match.',
    );
  }
};

/** True when the record was not written under the active key in the current format. */
export const needsRotation = (record: SecretRecord, keyring: SecretKeyring = loadSecretKeyring()): boolean => {
  assertRecord(record);
  return record.kid !== keyring.activeKid || !record.ciphertext.startsWith(`${SECRET_RECORD_VERSION}:`);
};

/**
 * Move a record to the active key: decrypt it with its own key and encrypt it
 * again under the active key with a fresh salt and IV. Returns the input
 * unchanged when it does not need rotation. The caller persists the result.
 */
export const reencrypt = async (
  record: SecretRecord,
  aad: SecretAad,
  keyring: SecretKeyring = loadSecretKeyring(),
): Promise<SecretRecord> => {
  if (!needsRotation(record, keyring)) return record;
  const plaintext = await decryptSecret(record, aad, keyring);
  return encryptSecret(plaintext, aad, keyring);
};
