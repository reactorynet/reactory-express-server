import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, mutation, query } from '@reactory/server-core/models/graphql/decorators/resolver';
import {
  USER_SECRET_ROLES,
  USER_SECRET_SERVICE_ID,
  ReactorySecretKind,
  ReactoryUserSecretMetadata,
  ReactoryUserSecretOutcome,
} from '../../types/UserSecret';
// The service is referenced as a type only: Bun cannot link a value import of a
// class that is reached through a barrel elsewhere.
import type { ReactoryUserSecretService } from '../../services/ReactoryUserSecretService';

// A module function, because `this` is a plain map when a resolver runs.
const service = (context: Reactory.Server.IReactoryContext): ReactoryUserSecretService =>
  context.getService<ReactoryUserSecretService>(USER_SECRET_SERVICE_ID);

/**
 * The owner of the call is always the signed-in user. No query or mutation
 * takes a user id: the wallet cannot be pointed at another user's secrets.
 */
const ownId = (context: Reactory.Server.IReactoryContext): string => String(context.user._id);

/** The fields of the GraphQL type - metadata only, no value and no ciphertext. */
const asSecret = (secret: ReactoryUserSecretMetadata) => ({
  key: secret.key,
  label: secret.label,
  kind: secret.kind,
  host: secret.host,
  createdAt: secret.createdAt,
  rotatedAt: secret.rotatedAt,
  lastUsedAt: secret.lastUsedAt,
  revoked: secret.revoked,
});

/** A write answers with the secret, or with a coded reason why it did not happen. */
const toResult = (outcome: ReactoryUserSecretOutcome) => (
  outcome.success && outcome.secret
    ? { __typename: 'ReactoryUserSecret', ...asSecret(outcome.secret) }
    : {
      __typename: 'ReactoryUserSecretError',
      code: outcome.code ?? 'UNKNOWN',
      message: outcome.message ?? 'The secret was not changed.',
    }
);

/**
 * Resolver for the user secret wallet (WP-05).
 *
 * `resolveForUse` is deliberately absent: it returns a plaintext and is for
 * server code only (see `services/ReactoryUserSecretService`).
 */
@(resolver as unknown as ClassDecorator)
class ReactoryUserSecretResolver {
  resolver: any;

  @roles(USER_SECRET_ROLES, 'args.context')
  @query('ReactoryUserSecrets')
  async secrets(_obj: unknown, _args: unknown, context: Reactory.Server.IReactoryContext) {
    return service(context).list(ownId(context));
  }

  @roles(USER_SECRET_ROLES, 'args.context')
  @mutation('ReactorySaveUserSecret')
  async save(
    _obj: unknown,
    args: { key: string; label: string; kind: ReactorySecretKind; secret: string; host?: string | null },
    context: Reactory.Server.IReactoryContext,
  ) {
    return toResult(await service(context).create(ownId(context), {
      key: args.key,
      label: args.label,
      kind: args.kind,
      secret: args.secret,
      host: args.host,
    }));
  }

  @roles(USER_SECRET_ROLES, 'args.context')
  @mutation('ReactoryRotateUserSecret')
  async rotate(
    _obj: unknown,
    args: { key: string; secret: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return toResult(await service(context).rotate(ownId(context), args.key, args.secret));
  }

  @roles(USER_SECRET_ROLES, 'args.context')
  @mutation('ReactoryRevokeUserSecret')
  async revoke(_obj: unknown, args: { key: string }, context: Reactory.Server.IReactoryContext) {
    return toResult(await service(context).revoke(ownId(context), args.key));
  }
}

export default ReactoryUserSecretResolver;
