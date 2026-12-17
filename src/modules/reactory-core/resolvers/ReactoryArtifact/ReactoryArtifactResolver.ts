import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, property, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver';
import { ARTIFACT_PUBLISHER_ROLES, ARTIFACT_SERVICE_ID } from '../../types/Artifact';
// Interfaces only, so imported as types: Bun cannot link a value import of one.
import type { ArtifactRouteInput, ReactoryArtifactInput, ReactoryArtifactView } from '../../types/Artifact';
import type { ArtifactListQuery, ArtifactResult, ReactoryArtifactService } from '../../services/ReactoryArtifactService';

// A module function, because `this` is a plain map when a resolver runs.
const service = (context: Reactory.Server.IReactoryContext): ReactoryArtifactService =>
  context.getService<ReactoryArtifactService>(ARTIFACT_SERVICE_ID);

const toResult = ({ item, ...outcome }: ArtifactResult<ReactoryArtifactView>) => ({ ...outcome, artifact: item });

/** Resolver for artifacts. Who may see or change one is decided in the service. */
@(resolver as unknown as ClassDecorator)
class ReactoryArtifactResolver {
  resolver: any;

  @roles(['USER', 'ANON'], 'args.context')
  @query('ReactoryArtifact')
  async artifact(_obj: unknown, args: { slug: string; preview?: boolean }, context: Reactory.Server.IReactoryContext) {
    return service(context).getArtifact(args.slug, args.preview === true);
  }

  @roles(['USER'], 'args.context')
  @query('ReactoryArtifacts')
  async artifacts(_obj: unknown, args: ArtifactListQuery, context: Reactory.Server.IReactoryContext) {
    return service(context).listArtifacts(args);
  }

  @roles(['USER'], 'args.context')
  @mutation('ReactoryArtifactSave')
  async save(
    _obj: unknown,
    args: { input: ReactoryArtifactInput; baseVersion?: number },
    context: Reactory.Server.IReactoryContext,
  ) {
    return toResult(await service(context).saveArtifact(args.input, { baseVersion: args.baseVersion }));
  }

  @roles(ARTIFACT_PUBLISHER_ROLES, 'args.context')
  @mutation('ReactoryArtifactPublish')
  async publish(
    _obj: unknown,
    args: { slug: string; route?: ArtifactRouteInput | null },
    context: Reactory.Server.IReactoryContext,
  ) {
    return toResult(await service(context).publishArtifact(args.slug, args.route));
  }

  @roles(ARTIFACT_PUBLISHER_ROLES, 'args.context')
  @mutation('ReactoryArtifactUnpublish')
  async unpublish(_obj: unknown, args: { slug: string }, context: Reactory.Server.IReactoryContext) {
    return toResult(await service(context).unpublishArtifact(args.slug));
  }

  @roles(['USER'], 'args.context')
  @mutation('ReactoryArtifactDelete')
  async remove(_obj: unknown, args: { slug: string }, context: Reactory.Server.IReactoryContext) {
    return toResult(await service(context).deleteArtifact(args.slug));
  }

  @roles(['USER', 'ANON'], 'args.context')
  @property('ReactoryArtifact', 'createdBy')
  async createdBy(artifact: ReactoryArtifactView, _args: unknown, context: Reactory.Server.IReactoryContext) {
    // A visitor who is not signed in has no business knowing who wrote a page.
    if (!artifact.createdBy || context.hasRole('USER') !== true) return null;
    const users = context.getService<Reactory.Service.IReactoryUserService>('core.UserService@1.0.0');
    return users.findUserById(String(artifact.createdBy));
  }
}

export default ReactoryArtifactResolver;
