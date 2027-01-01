/**
 * Types for the user secret wallet (WP-05): a named credential a user holds -
 * a git PAT, a provider key, a webhook token.
 *
 * The secret itself is stored once, encrypted, in `ciphertext`
 * (see `utils/credentialEncryption.ts`). Nothing in these types carries the
 * plaintext, and `ReactoryUserSecretMetadata` - the shape every read path
 * returns - has no `ciphertext` at all.
 */

export const USER_SECRET_SERVICE_ID = 'core.ReactoryUserSecretService@1.0.0';

/** Roles that may use the wallet. Every signed-in user owns their own entries. */
export const USER_SECRET_ROLES = ['USER', 'ADMIN'];

/** The kinds of credential the wallet holds. */
export const REACTORY_SECRET_KINDS = [
  'PAT',
  'GIT_HOST_TOKEN',
  'API_KEY',
  'WEBHOOK_CUSTOM',
  'OTHER',
] as const;

export type ReactorySecretKind = (typeof REACTORY_SECRET_KINDS)[number];

/** True when `kind` is one of REACTORY_SECRET_KINDS. */
export const isReactorySecretKind = (kind: unknown): kind is ReactorySecretKind =>
  typeof kind === 'string' && (REACTORY_SECRET_KINDS as readonly string[]).includes(kind);

/**
 * A key names a secret for one user: lower or upper case letters, digits, dot,
 * dash, underscore and colon, starting with a letter or digit, at most 64
 * characters. It is never a path or a URL, so it cannot carry a host or a token.
 */
export const SECRET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const isValidSecretKey = (key: unknown): key is string =>
  typeof key === 'string' && SECRET_KEY_PATTERN.test(key);

/**
 * What a read path may return about a secret. Metadata only: the ciphertext and
 * the plaintext are not part of this shape.
 */
export interface ReactoryUserSecretMetadata {
  key: string;
  label: string;
  kind: ReactorySecretKind;
  /** The host the credential is for, e.g. 'github.com'. Drives the host lookup. */
  host: string | null;
  createdAt: Date | null;
  rotatedAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  revoked: boolean;
}

/** The stored record. Server-side only: `ciphertext` never leaves the service. */
export interface ReactoryUserSecretRecord {
  _id?: any;
  /** Owner. Every query is scoped to it and it is never taken from a GraphQL argument. */
  user: any;
  key: string;
  label: string;
  kind: ReactorySecretKind;
  host?: string | null;
  /** `encryptCredential(secret)` - the `enc:` envelope, never plaintext. */
  ciphertext: string;
  meta?: Record<string, any> | null;
  createdAt?: Date | null;
  rotatedAt?: Date | null;
  lastUsedAt?: Date | null;
  revokedAt?: Date | null;
}

/** What a caller sends to store a secret. */
export interface ReactoryUserSecretInput {
  key: string;
  label: string;
  kind: ReactorySecretKind;
  secret: string;
  host?: string | null;
  meta?: Record<string, any> | null;
}

/**
 * Reasons a wallet call can be refused. The resolver maps each to a
 * `ReactoryUserSecretError` so the client shows a message of its own.
 */
export type ReactoryUserSecretErrorCode =
  /** The caller may not touch this secret: it belongs to someone else. */
  | 'FORBIDDEN'
  /** The user already has a secret under this key. */
  | 'KEY_TAKEN'
  /** No secret under this key for that user. */
  | 'NOT_FOUND'
  /** The secret was revoked; it can no longer be used or rotated. */
  | 'REVOKED'
  | 'INVALID_KEY'
  | 'INVALID_LABEL'
  | 'INVALID_KIND'
  | 'INVALID_SECRET'
  /** REACTORY_CREDENTIAL_KEY is not set, so nothing can be encrypted. */
  | 'ENCRYPTION_NOT_CONFIGURED';

/** The outcome of a wallet write. `secret` is metadata, never the value. */
export interface ReactoryUserSecretOutcome {
  success: boolean;
  secret?: ReactoryUserSecretMetadata;
  code?: ReactoryUserSecretErrorCode;
  message?: string;
  /** True when something was actually stored/changed (used for auditing). */
  changed?: boolean;
}
