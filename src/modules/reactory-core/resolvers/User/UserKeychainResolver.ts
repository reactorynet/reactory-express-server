/**
 * GraphQL for the signed-in user's keychain (WP-11): `userSecrets`,
 * `setUserSecret` and `deleteUserSecret`.
 *
 * Each operation acts on the caller's own keychain in the current client; no
 * argument names another user or client. `UserKeychainService.resolve` is not
 * reachable from here. No field returns a value, and errors are reduced to the
 * keychain's own messages, which never contain one.
 */
import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver';
import type UserKeychainService from '@reactory/server-modules/reactory-core/services/Keychain/UserKeychainService';
import type { IUserSecretMetadata } from '@reactory/server-modules/reactory-core/services/Keychain/UserKeychainService';
import {
  USER_KEYCHAIN_SERVICE_ID,
  UserKeychainError,
} from '@reactory/server-modules/reactory-core/services/Keychain/errors';

interface IUserSecretInput {
  name: string;
  value: string;
  description?: string | null;
}

const keychainFor = (context: Reactory.Server.IReactoryContext): UserKeychainService => {
  const keychain = context.getService<UserKeychainService>(USER_KEYCHAIN_SERVICE_ID);
  if (!keychain) {
    throw new UserKeychainError('INTERNAL', 'The keychain is not available on this server.');
  }
  return keychain;
};

/**
 * Keychain errors pass through. Anything else is logged by name and replaced,
 * so no driver or validation message can carry input back to the client.
 */
const safely = async <T>(
  context: Reactory.Server.IReactoryContext,
  operation: string,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof UserKeychainError) throw error;
    try {
      context.log(
        `[UserKeychain] ${operation} failed: ${(error as Error)?.name ?? 'Error'}`,
        {},
        'error',
        USER_KEYCHAIN_SERVICE_ID,
      );
    } catch {
      /* ignore */
    }
    throw new UserKeychainError('INTERNAL', `The keychain could not complete ${operation}.`);
  }
};

// `resolver` is a no-op class decorator that returns undefined, so it is applied
// bare; the cast satisfies TS1329 (same as ReactoryRoleResolver).
@(resolver as unknown as ClassDecorator)
class UserKeychainResolver {
  resolver: any;

  @roles(['USER'])
  @query('userSecrets')
  async userSecrets(
    _parent: unknown,
    _args: unknown,
    context: Reactory.Server.IReactoryContext,
  ): Promise<IUserSecretMetadata[]> {
    return safely(context, 'userSecrets', () => keychainFor(context).list());
  }

  @roles(['USER'])
  @mutation('setUserSecret')
  async setUserSecret(
    _parent: unknown,
    args: { input: IUserSecretInput },
    context: Reactory.Server.IReactoryContext,
  ): Promise<IUserSecretMetadata> {
    const input = args?.input;
    // An absent `description` keeps the current one; an explicit null clears it.
    const description = input && Object.prototype.hasOwnProperty.call(input, 'description')
      ? input.description ?? null
      : undefined;
    return safely(context, 'setUserSecret', () =>
      keychainFor(context).set(input?.name, input?.value, description),
    );
  }

  @roles(['USER'])
  @mutation('deleteUserSecret')
  async deleteUserSecret(
    _parent: unknown,
    args: { name: string },
    context: Reactory.Server.IReactoryContext,
  ): Promise<boolean> {
    return safely(context, 'deleteUserSecret', () => keychainFor(context).remove(args?.name));
  }
}

export default UserKeychainResolver;
