import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, query } from '@reactory/server-core/models/graphql/decorators/resolver';
import { buildModuleCatalogue, IReactoryModuleEntry } from '../../moduleCatalogue';

/**
 * Resolver for the module catalogue: every loaded backend module and what it
 * supplies. It is derived from the modules loaded for the current context, so
 * it always matches what the running server has.
 */
// `resolver` is a no-op class decorator that returns undefined, so it must be
// applied bare (see ReactoryRoleResolver).
@(resolver as unknown as ClassDecorator)
export class ReactoryModuleResolver {
  resolver: any;

  @roles(['USER'])
  @query('ReactoryModules')
  async modules(
    _obj: unknown,
    _args: unknown,
    context: Reactory.Server.IReactoryContext,
  ): Promise<IReactoryModuleEntry[]> {
    const catalogue = buildModuleCatalogue(context.modules);
    context.debug(`Module catalogue resolved: ${catalogue.length} modules`);
    return catalogue;
  }
}

export default ReactoryModuleResolver;
