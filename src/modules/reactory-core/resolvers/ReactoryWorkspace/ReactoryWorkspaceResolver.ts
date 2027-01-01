import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver';
import { WORKSPACE_SERVICE_ID, WorkspaceError } from '../../services/ReactoryWorkspaceService';
// Interfaces only, so imported as types: Bun cannot link a value import of one.
import type {
  ICreateWorkspaceInput,
  IGitCreateBranchInput,
  IGitDeleteBranchInput,
  IGitPullInput,
  IGitPushInput,
  IWorkspaceFolderInput,
  ReactoryWorkspaceService,
} from '../../services/ReactoryWorkspaceService';

/**
 * Workspace management: read a `.code-workspace`, create one, add, relabel or
 * remove a folder, delete one — and, since WP-03, create, rename and delete
 * what is inside a workspace folder (decision D5).
 *
 * The git read model (WP-04) rides on the same resolvers: `ReactoryWorkspace`
 * fills in each folder's repository, `ReactoryWorkspaceGitInfo` reports the
 * repository holding any directory inside a folder (the nested-repo badge, Q1),
 * and `ReactoryWorkspaceGitBranches` lists a repository's branches.
 *
 * The resolver is a transport layer. Everything a caller may or may not do is
 * decided in `ReactoryWorkspaceService`, and every refusal arrives as a
 * `WorkspaceError` whose `code` the union carries to the client.
 *
 * A module function, because `this` is a plain merged map when a resolver runs,
 * so a `this.service()` helper would throw.
 */
const service = (context: Reactory.Server.IReactoryContext): ReactoryWorkspaceService =>
  context.getService<ReactoryWorkspaceService>(WORKSPACE_SERVICE_ID);

export interface IWorkspaceErrorView {
  __typename: 'ReactoryWorkspaceError';
  code: string;
  message: string;
  details: string | null;
}

const errorView = (error: WorkspaceError): IWorkspaceErrorView => ({
  __typename: 'ReactoryWorkspaceError',
  code: error.code,
  message: error.message,
  details: error.details ?? null,
});

/**
 * Run one service call and turn a refusal into the union's error arm. Anything
 * that is not a `WorkspaceError` is a bug and stays a GraphQL error.
 */
const attempt = <T>(run: () => T): T | IWorkspaceErrorView => {
  try {
    return run();
  } catch (err) {
    if (err instanceof WorkspaceError) return errorView(err);
    throw err;
  }
};

/**
 * The same, for a service call that has to wait on git. A refusal becomes the
 * error arm; anything else rejects, so a bug still surfaces as a GraphQL error.
 */
const attemptAsync = async <T>(run: () => T | Promise<T>): Promise<T | IWorkspaceErrorView> => {
  try {
    return await run();
  } catch (err) {
    if (err instanceof WorkspaceError) return errorView(err);
    throw err;
  }
};

/** Resolver for `.code-workspace` files. */
@(resolver as unknown as ClassDecorator)
export class ReactoryWorkspaceResolver {
  resolver: any;

  @roles(['USER', 'ADMIN'], 'args.context')
  @query('ReactoryWorkspace')
  workspace(
    _obj: unknown,
    args: { workspace: string; refresh?: boolean },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() => service(context).readWithGit(args.workspace));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @query('ReactoryWorkspaceGitInfo')
  gitInfo(
    _obj: unknown,
    args: { workspace: string; path: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() => service(context).gitInfo(args.workspace, args.path));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @query('ReactoryWorkspaceGitBranches')
  gitBranches(
    _obj: unknown,
    args: { workspace: string; folder: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() => service(context).gitBranches(args.workspace, args.folder));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @query('ReactoryWorkspaceDefaultRoot')
  defaultRoot(
    _obj: unknown,
    _args: Record<string, unknown>,
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() => service(context).defaultRoot());
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryCreateWorkspace')
  createWorkspace(
    _obj: unknown,
    args: ICreateWorkspaceInput,
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() => service(context).create(args));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryAddWorkspaceFolder')
  addFolder(
    _obj: unknown,
    args: { workspace: string; folder: IWorkspaceFolderInput },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() => service(context).addFolder(args.workspace, args.folder));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryRenameWorkspaceFolder')
  renameFolder(
    _obj: unknown,
    args: { workspace: string; folderPath: string; name?: string | null },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() => service(context).renameFolder(args.workspace, args.folderPath, args.name));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryRemoveWorkspaceFolder')
  removeFolder(
    _obj: unknown,
    args: { workspace: string; folderPath: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() => service(context).removeFolder(args.workspace, args.folderPath));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryDeleteWorkspace')
  deleteWorkspace(
    _obj: unknown,
    args: { workspace: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() => service(context).deleteWorkspace(args.workspace));
  }

  /* ------------------------------------------------------- git mutations */

  /**
   * The five git mutations (WP-07). Thin, like the rest: which repository may
   * be touched, what the names may be, what the credential is and what is
   * recorded are all decided in the service. None of them takes a token —
   * `credentialRef` is a wallet key — and none of them names a repository the
   * workspace does not list.
   */
  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceGitPull')
  gitPull(
    _obj: unknown,
    args: { workspace: string; folder: string } & IGitPullInput,
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() =>
      service(context).gitPull(args.workspace, args.folder, {
        remote: args.remote,
        branch: args.branch,
        rebase: args.rebase,
        credentialRef: args.credentialRef,
      }),
    );
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceGitPush')
  gitPush(
    _obj: unknown,
    args: { workspace: string; folder: string } & IGitPushInput,
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() =>
      service(context).gitPush(args.workspace, args.folder, {
        remote: args.remote,
        branch: args.branch,
        setUpstream: args.setUpstream,
        credentialRef: args.credentialRef,
      }),
    );
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceGitCreateBranch')
  gitCreateBranch(
    _obj: unknown,
    args: { workspace: string; folder: string } & IGitCreateBranchInput,
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() =>
      service(context).gitCreateBranch(args.workspace, args.folder, {
        name: args.name,
        checkout: args.checkout,
        startPoint: args.startPoint,
      }),
    );
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceGitCheckout')
  gitCheckout(
    _obj: unknown,
    args: { workspace: string; folder: string; name: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() => service(context).gitCheckout(args.workspace, args.folder, args.name));
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceGitDeleteBranch')
  gitDeleteBranch(
    _obj: unknown,
    args: { workspace: string; folder: string } & IGitDeleteBranchInput,
    context: Reactory.Server.IReactoryContext,
  ) {
    return attemptAsync(() =>
      service(context).gitDeleteBranch(args.workspace, args.folder, {
        name: args.name,
        remote: args.remote,
        deleteRemote: args.deleteRemote,
        force: args.force,
        credentialRef: args.credentialRef,
      }),
    );
  }

  /*
   * WP-03 — item CRUD inside a workspace folder (decision D5). Removing a folder
   * from a workspace is metadata only; these are the separate, explicit actions
   * on what is on disk, and they are confined to one folder the workspace lists.
   * The legacy `ReactoryCreateFolder` / `ReactoryDeleteFolder` /
   * `ReactoryMoveItem` resolvers are deliberately not used here.
   */

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceCreateFolder')
  createFolder(
    _obj: unknown,
    args: { workspace: string; folder: string; path: string; name: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() =>
      service(context).createFolder(args.workspace, args.folder, args.path, args.name),
    );
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceCreateFile')
  createFile(
    _obj: unknown,
    args: { workspace: string; folder: string; path: string; name: string; content?: string | null },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() =>
      service(context).createFile(args.workspace, args.folder, args.path, args.name, args.content),
    );
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceRenameItem')
  renameItem(
    _obj: unknown,
    args: { workspace: string; folder: string; path: string; name: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() =>
      service(context).renameItem(args.workspace, args.folder, args.path, args.name),
    );
  }

  @roles(['USER', 'ADMIN'], 'args.context')
  @mutation('ReactoryWorkspaceDeleteItem')
  deleteItem(
    _obj: unknown,
    args: { workspace: string; folder: string; path: string; recursive?: boolean | null },
    context: Reactory.Server.IReactoryContext,
  ) {
    return attempt(() =>
      service(context).deleteItem(args.workspace, args.folder, args.path, args.recursive),
    );
  }
}

export default ReactoryWorkspaceResolver;
