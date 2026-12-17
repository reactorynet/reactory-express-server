import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver';
import { ENVIRONMENT_SERVICE_ID } from '../../services/ReactoryEnvironmentService';
// `import type`: decorators make these types part of the compiled code otherwise,
// and Bun then fails to start because no such export exists.
import type {
  IEnvironmentVariablePage,
  IEnvironmentVariableQuery,
  ReactoryEnvironmentService,
} from '../../services/ReactoryEnvironmentService';
import type { IEnvironmentVariable } from '../../environment';

/** Resolver for the environment variables that the loaded modules use. */
// `resolver` is a no-op class decorator that returns undefined, so it must be
// applied bare (see ReactoryRoleResolver).
@(resolver as unknown as ClassDecorator)
export class EnvironmentResolver {
  resolver: any;

  @roles(['ADMIN'])
  @query('ReactoryEnvironmentVariables')
  async environmentVariables(
    _obj: unknown,
    args: IEnvironmentVariableQuery,
    context: Reactory.Server.IReactoryContext,
  ): Promise<IEnvironmentVariablePage> {
    return context.getService<ReactoryEnvironmentService>(ENVIRONMENT_SERVICE_ID).listVariables(args);
  }

  @roles(['ADMIN'])
  @mutation('ReactorySetEnvironmentVariable')
  async setEnvironmentVariable(
    _obj: unknown,
    args: { key: string; value: string },
    context: Reactory.Server.IReactoryContext,
  ): Promise<IEnvironmentVariable> {
    return context.getService<ReactoryEnvironmentService>(ENVIRONMENT_SERVICE_ID).setVariable(args.key, args.value);
  }
}

export default EnvironmentResolver;
