/**
 * Input rules for the keychain. Shared by the service and its GraphQL layer.
 */
import { UserKeychainError } from './errors';

/** Longest secret name, in characters. */
export const MAX_SECRET_NAME_LENGTH = 128;

/** Largest secret value, in UTF-8 bytes (16 KiB: room for a PEM key or a JSON key file). */
export const MAX_SECRET_VALUE_BYTES = 16 * 1024;

/** Longest description, in characters. */
export const MAX_SECRET_DESCRIPTION_LENGTH = 500;

/**
 * Letters, digits, underscore, dash and dot. The first character is a letter,
 * digit or underscore, so names such as `.` or `-x` are refused.
 */
export const SECRET_NAME_PATTERN = new RegExp(
  `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,${MAX_SECRET_NAME_LENGTH - 1}}$`,
);

export const isValidSecretName = (name: unknown): name is string =>
  typeof name === 'string' && SECRET_NAME_PATTERN.test(name);

export const assertSecretName = (name: unknown): string => {
  if (!isValidSecretName(name)) {
    throw new UserKeychainError(
      'INVALID_NAME',
      `A secret name is 1-${MAX_SECRET_NAME_LENGTH} letters, digits, "_", "-" or ".", ` +
        'and starts with a letter, digit or "_".',
    );
  }
  return name;
};

/** Never echoes the value, not even its length. */
export const assertSecretValue = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new UserKeychainError('INVALID_VALUE', 'A secret value must be a non-empty string.');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_VALUE_BYTES) {
    throw new UserKeychainError(
      'INVALID_VALUE',
      `A secret value must be at most ${MAX_SECRET_VALUE_BYTES} bytes.`,
    );
  }
  return value;
};

/**
 * `undefined` means "leave as is". `null` or a blank string clears the
 * description. Anything else is trimmed and length-checked.
 */
export const normaliseSecretDescription = (description: unknown): string | null | undefined => {
  if (description === undefined) return undefined;
  if (description === null) return null;
  if (typeof description !== 'string') {
    throw new UserKeychainError('INVALID_DESCRIPTION', 'A secret description must be a string.');
  }
  const trimmed = description.trim();
  if (trimmed.length > MAX_SECRET_DESCRIPTION_LENGTH) {
    throw new UserKeychainError(
      'INVALID_DESCRIPTION',
      `A secret description must be at most ${MAX_SECRET_DESCRIPTION_LENGTH} characters.`,
    );
  }
  return trimmed === '' ? null : trimmed;
};
