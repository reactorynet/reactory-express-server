export {
  default as UserKeychainService,
  AUDIT_SERVICE_ID,
  USER_SECRET_AUDIT_ACTIONS,
  USER_SECRET_AUDIT_RESOURCE,
} from './UserKeychainService';
export type {
  IAuditWriter,
  IUserKeychainOwner,
  IUserKeychainServiceProps,
  IUserSecretMetadata,
  IUserSecretPurpose,
  IUserSecretResolveRequest,
} from './UserKeychainService';
export { issueUserKeychainCapability, isUserKeychainCapability } from './capability';
export type { UserKeychainCapability } from './capability';
export { USER_KEYCHAIN_SERVICE_ID, UserKeychainError, isUserKeychainError } from './errors';
export type { UserKeychainErrorCode } from './errors';
export {
  MAX_SECRET_DESCRIPTION_LENGTH,
  MAX_SECRET_NAME_LENGTH,
  MAX_SECRET_VALUE_BYTES,
  SECRET_NAME_PATTERN,
  isValidSecretName,
} from './validation';
export { userSecretAad } from './aad';
