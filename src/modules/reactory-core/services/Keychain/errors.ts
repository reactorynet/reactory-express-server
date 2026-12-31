/**
 * Errors thrown by `UserKeychainService`.
 *
 * Messages are written for the person who sees them and never contain a
 * secret value, ciphertext or key material. They may contain a secret's name,
 * which is not secret.
 */

export const USER_KEYCHAIN_SERVICE_ID = 'core.UserKeychainService@1.0.0';

export type UserKeychainErrorCode =
  /** No signed-in user on the context, or the anonymous user. */
  | 'UNAUTHENTICATED'
  /** No current Reactory client on the context. */
  | 'NO_CLIENT'
  /**
   * The context was lent to a workflow step that runs under an approval
   * (or derives from such a context): it gives no access to the keychain.
   */
  | 'APPROVED_STEP'
  | 'INVALID_NAME'
  | 'INVALID_VALUE'
  | 'INVALID_DESCRIPTION'
  /** `resolve` was called without a capability issued by this module. */
  | 'CAPABILITY_REQUIRED'
  /** `resolve` was given an owner that is not a pair of ObjectIds. */
  | 'INVALID_OWNER'
  /** `resolve` was given no purpose, or a malformed one. */
  | 'INVALID_PURPOSE'
  | 'NOT_FOUND'
  /** No encryption key is configured; secrets cannot be stored or read. */
  | 'KEYRING_MISSING'
  /** The encryption key configuration cannot be parsed. */
  | 'KEYRING_INVALID'
  /** The record names a key id that is no longer configured. */
  | 'UNKNOWN_KEY_ID'
  /** The record does not decrypt for this owner and name. */
  | 'DECRYPT_FAILED'
  /** `resolve` could not write its audit event, so it returned nothing. */
  | 'AUDIT_FAILED'
  /** Anything else. The cause is logged, not returned. */
  | 'INTERNAL';

export class UserKeychainError extends Error {
  readonly code: UserKeychainErrorCode;

  /** Read by GraphQL into the error's `extensions`. */
  readonly extensions: { code: UserKeychainErrorCode; service: string };

  constructor(code: UserKeychainErrorCode, message: string) {
    super(message);
    this.name = 'UserKeychainError';
    this.code = code;
    this.extensions = { code, service: USER_KEYCHAIN_SERVICE_ID };
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export const isUserKeychainError = (error: unknown): error is UserKeychainError =>
  error instanceof UserKeychainError;
