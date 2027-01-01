import fs from 'fs';
import path from 'path';
import ReactoryWorkspaceResolver from '../ReactoryWorkspaceResolver';
import { WORKSPACE_SERVICE_ID, WorkspaceError } from '../../../services/ReactoryWorkspaceService';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
}));

/**
 * The graph registry harvests a resolver by creating an object from the class
 * prototype without running its constructor, then spreads the decorator-built
 * map into one shared root object. `this` inside a resolver is therefore a plain
 * map with no prototype chain back to the class, so every function is invoked
 * here fully detached.
 */
const harvest = () => {
  const instance: any = Object.create((ReactoryWorkspaceResolver as any).prototype);
  const map = instance.resolver;
  return {
    Query: { ...map.Query },
    Mutation: { ...map.Mutation },
  };
};

describe('ReactoryWorkspaceResolver', () => {
  let workspaceService: any;
  let context: any;

  beforeEach(() => {
    workspaceService = {
      read: jest.fn(),
      readWithGit: jest.fn(),
      gitInfo: jest.fn(),
      gitBranches: jest.fn(),
      defaultRoot: jest.fn(),
      create: jest.fn(),
      addFolder: jest.fn(),
      renameFolder: jest.fn(),
      removeFolder: jest.fn(),
      deleteWorkspace: jest.fn(),
      gitPull: jest.fn(),
      gitPush: jest.fn(),
      gitCreateBranch: jest.fn(),
      gitCheckout: jest.fn(),
      gitDeleteBranch: jest.fn(),
      createFolder: jest.fn(),
      createFile: jest.fn(),
      renameItem: jest.fn(),
      deleteItem: jest.fn(),
    };
    context = {
      user: { _id: 'user-1', email: 'user@reactory.net' },
      partner: { _id: 'partner-1' },
      hasRole: jest.fn((role: string) => ['USER', 'ADMIN'].includes(role)),
      getService: jest.fn(() => workspaceService),
      log: jest.fn(),
    };
  });

  it('binds every SDL query and mutation to a resolver entry', () => {
    const sdl = fs.readFileSync(
      path.join(__dirname, '../../../graph/types/System/Workspace.graphql'),
      'utf8',
    );
    const map = harvest();

    expect(Object.keys(map.Query).sort()).toEqual([
      'ReactoryWorkspace',
      'ReactoryWorkspaceDefaultRoot',
      'ReactoryWorkspaceGitBranches',
      'ReactoryWorkspaceGitInfo',
    ]);
    expect(Object.keys(map.Mutation).sort()).toEqual([
      'ReactoryAddWorkspaceFolder',
      'ReactoryCreateWorkspace',
      'ReactoryDeleteWorkspace',
      'ReactoryRemoveWorkspaceFolder',
      'ReactoryRenameWorkspaceFolder',
      'ReactoryWorkspaceCreateFile',
      'ReactoryWorkspaceCreateFolder',
      'ReactoryWorkspaceDeleteItem',
      'ReactoryWorkspaceGitCheckout',
      'ReactoryWorkspaceGitCreateBranch',
      'ReactoryWorkspaceGitDeleteBranch',
      'ReactoryWorkspaceGitPull',
      'ReactoryWorkspaceGitPush',
      'ReactoryWorkspaceRenameItem',
    ]);

    // Each entry is declared in the schema, and each mutation is USER/ADMIN only.
    // A query with arguments is `Name(`, one without is `Name:`.
    Object.keys(map.Query).forEach((name) => {
      expect(sdl).toMatch(new RegExp(`\\b${name}\\s*[(:]`));
    });
    Object.keys(map.Mutation).forEach((name) => {
      const line = sdl.split('\n').find((candidate) => candidate.trim().startsWith(`${name}(`));
      expect(line).toBeDefined();
      expect(line).toContain('@auth(roles: ["USER", "ADMIN"])');
    });
  });

  it('declares both git queries USER/ADMIN, and the git fields on the workspace and its folders', () => {
    const sdl = fs.readFileSync(
      path.join(__dirname, '../../../graph/types/System/Workspace.graphql'),
      'utf8',
    );

    ['ReactoryWorkspaceGitInfo', 'ReactoryWorkspaceGitBranches'].forEach((name) => {
      const line = sdl.split('\n').find((candidate) => candidate.trim().startsWith(`${name}(`));
      expect(line).toBeDefined();
      expect(line).toContain('@auth(roles: ["USER", "ADMIN"])');
    });
    expect(sdl).toMatch(/type ReactoryWorkspaceGitInfo \{[\s\S]*?branch: String/);
    expect(sdl).toMatch(/type ReactoryGitBranch \{[\s\S]*?lastCommitAt: String/);
    expect(sdl).toMatch(/type ReactoryGitBranchList \{[\s\S]*?remote: \[ReactoryGitBranch!\]!/);
    expect(sdl).toMatch(/union ReactoryGitBranchResult = ReactoryGitBranchList \| ReactoryWorkspaceError/);
  });

  it('reads a workspace through core.ReactoryWorkspaceService@1.0.0', async () => {
    const view = { __typename: 'ReactoryWorkspace', id: '/w/a.code-workspace', folders: [] as unknown[] };
    workspaceService.readWithGit.mockResolvedValue(view);

    const result = await harvest().Query.ReactoryWorkspace(
      {},
      { workspace: '/w/a.code-workspace', refresh: true },
      context,
    );

    expect(context.getService).toHaveBeenCalledWith(WORKSPACE_SERVICE_ID);
    expect(workspaceService.readWithGit).toHaveBeenCalledWith('/w/a.code-workspace');
    expect(result).toBe(view);
  });

  it('returns the repository holding a path from the service', async () => {
    const info = { __typename: 'ReactoryWorkspaceGitInfo', isGitRepo: true, branch: 'main' };
    workspaceService.gitInfo.mockResolvedValue(info);

    const result = await harvest().Query.ReactoryWorkspaceGitInfo(
      {},
      { workspace: '/w/all.code-workspace', path: 'server' },
      context,
    );

    expect(workspaceService.gitInfo).toHaveBeenCalledWith('/w/all.code-workspace', 'server');
    expect(result).toBe(info);
  });

  it('returns a branch list from the service', async () => {
    const list = { __typename: 'ReactoryGitBranchList', current: 'main', local: [] as unknown[], remote: [] as unknown[] };
    workspaceService.gitBranches.mockResolvedValue(list);

    const result = await harvest().Query.ReactoryWorkspaceGitBranches(
      {},
      { workspace: '/w/all.code-workspace', folder: '/w/server' },
      context,
    );

    expect(workspaceService.gitBranches).toHaveBeenCalledWith('/w/all.code-workspace', '/w/server');
    expect(result).toBe(list);
  });

  it('turns a git refusal into the union error arm', async () => {
    workspaceService.gitInfo.mockRejectedValue(new WorkspaceError('NOT_A_GIT_REPO', 'not a repo', '/w/plain'));

    const result = await harvest().Query.ReactoryWorkspaceGitInfo(
      {},
      { workspace: '/w/all.code-workspace', path: 'plain' },
      context,
    );

    expect(result).toEqual({
      __typename: 'ReactoryWorkspaceError',
      code: 'NOT_A_GIT_REPO',
      message: 'not a repo',
      details: '/w/plain',
    });
  });

  it('turns an unreadable repository into a coded refusal rather than a GraphQL error', async () => {
    workspaceService.gitInfo.mockRejectedValue(
      new WorkspaceError('GIT_UNAVAILABLE', 'git could not read the repository holding /w/app', 'status: fatal: index file corrupt'),
    );

    const result = await harvest().Query.ReactoryWorkspaceGitInfo(
      {},
      { workspace: '/w/all.code-workspace', path: 'app' },
      context,
    );

    expect(result).toEqual({
      __typename: 'ReactoryWorkspaceError',
      code: 'GIT_UNAVAILABLE',
      message: 'git could not read the repository holding /w/app',
      details: 'status: fatal: index file corrupt',
    });
  });

  it('lets an unexpected async error reject instead of becoming a refusal', async () => {
    workspaceService.gitBranches.mockRejectedValue(new TypeError('boom'));

    await expect(
      harvest().Query.ReactoryWorkspaceGitBranches(
        {},
        { workspace: '/w/all.code-workspace', folder: '/w/a' },
        context,
      ),
    ).rejects.toThrow(TypeError);
  });

  it('returns the suggested root from the service', () => {
    const root = { __typename: 'ReactoryWorkspaceDefaultRoot', path: '/w', root: '/w', source: 'desktop-home', writable: true };
    workspaceService.defaultRoot.mockReturnValue(root);

    expect(harvest().Query.ReactoryWorkspaceDefaultRoot({}, {}, context)).toBe(root);
  });

  it('passes a create straight through to the service', () => {
    const args = { name: 'all', path: '/w', folders: [{ name: 'A', path: '/w/a' }] };
    workspaceService.create.mockReturnValue({ __typename: 'ReactoryWorkspace' });

    harvest().Mutation.ReactoryCreateWorkspace({}, args, context);

    expect(workspaceService.create).toHaveBeenCalledWith(args);
  });

  it('passes a folder relabel straight through to the service', () => {
    const view = { __typename: 'ReactoryWorkspace', id: '/w/all.code-workspace', folders: [] as unknown[] };
    workspaceService.renameFolder.mockReturnValue(view);

    const result = harvest().Mutation.ReactoryRenameWorkspaceFolder(
      {},
      { workspace: '/w/all.code-workspace', folderPath: './app', name: 'App' },
      context,
    );

    expect(workspaceService.renameFolder).toHaveBeenCalledWith('/w/all.code-workspace', './app', 'App');
    expect(result).toBe(view);
  });

  it('passes a null name through, so the alias is cleared', () => {
    harvest().Mutation.ReactoryRenameWorkspaceFolder(
      {},
      { workspace: '/w/all.code-workspace', folderPath: '/w/app', name: null },
      context,
    );

    expect(workspaceService.renameFolder).toHaveBeenCalledWith('/w/all.code-workspace', '/w/app', null);
  });

  it('turns a WorkspaceError into the union error arm with its code', () => {
    workspaceService.addFolder.mockImplementation(() => {
      throw new WorkspaceError('FOLDER_EXISTS', '/w/a is already part of this workspace', '/w/a');
    });

    const result = harvest().Mutation.ReactoryAddWorkspaceFolder(
      {},
      { workspace: '/w/all.code-workspace', folder: { path: '/w/a' } },
      context,
    );

    expect(result).toEqual({
      __typename: 'ReactoryWorkspaceError',
      code: 'FOLDER_EXISTS',
      message: '/w/a is already part of this workspace',
      details: '/w/a',
    });
  });

  it('reports no details when the refusal has none', async () => {
    workspaceService.readWithGit.mockRejectedValue(new WorkspaceError('WORKSPACE_NOT_FOUND', 'No workspace file there'));

    const result = await harvest().Query.ReactoryWorkspace({}, { workspace: '/nope.code-workspace' }, context);

    expect(result).toEqual({
      __typename: 'ReactoryWorkspaceError',
      code: 'WORKSPACE_NOT_FOUND',
      message: 'No workspace file there',
      details: null,
    });
  });

  it('lets an unexpected error through as an error, not as a refusal', () => {
    workspaceService.removeFolder.mockImplementation(() => {
      throw new TypeError('boom');
    });

    expect(() =>
      harvest().Mutation.ReactoryRemoveWorkspaceFolder(
        {},
        { workspace: '/w/all.code-workspace', folderPath: '/w/a' },
        context,
      ),
    ).toThrow(TypeError);
  });

  it('delegates a delete and returns the service result', () => {
    const deleted = { __typename: 'ReactoryWorkspaceDeleteSuccess', path: '/w/all.code-workspace', name: 'all' };
    workspaceService.deleteWorkspace.mockReturnValue(deleted);

    expect(harvest().Mutation.ReactoryDeleteWorkspace({}, { workspace: '/w/all.code-workspace' }, context)).toBe(deleted);
    expect(workspaceService.deleteWorkspace).toHaveBeenCalledWith('/w/all.code-workspace');
  });

  /* ---------------------------------------------------- git mutations */

  const gitView = {
    __typename: 'ReactoryGitOperationSuccess',
    ok: true,
    message: 'Pushed to the remote.',
    git: { __typename: 'ReactoryWorkspaceGitInfo', isGitRepo: true, branch: 'main' },
  };

  it('passes a git pull through with its flags and its wallet key', async () => {
    workspaceService.gitPull.mockResolvedValue(gitView);

    const result = await harvest().Mutation.ReactoryWorkspaceGitPull(
      {},
      {
        workspace: '/w/all.code-workspace',
        folder: 'App',
        remote: 'origin',
        branch: 'main',
        rebase: true,
        credentialRef: 'github-pat',
      },
      context,
    );

    expect(workspaceService.gitPull).toHaveBeenCalledWith('/w/all.code-workspace', 'App', {
      remote: 'origin',
      branch: 'main',
      rebase: true,
      credentialRef: 'github-pat',
    });
    expect(result).toBe(gitView);
  });

  it('passes a git push through, including setUpstream', async () => {
    workspaceService.gitPush.mockResolvedValue(gitView);

    const result = await harvest().Mutation.ReactoryWorkspaceGitPush(
      {},
      { workspace: '/w/all.code-workspace', folder: 'App', setUpstream: true },
      context,
    );

    expect(workspaceService.gitPush).toHaveBeenCalledWith('/w/all.code-workspace', 'App', {
      remote: undefined,
      branch: undefined,
      setUpstream: true,
      credentialRef: undefined,
    });
    expect(result).toBe(gitView);
  });

  it('passes branch create, checkout and delete through', async () => {
    workspaceService.gitCreateBranch.mockResolvedValue(gitView);
    workspaceService.gitCheckout.mockResolvedValue(gitView);
    workspaceService.gitDeleteBranch.mockResolvedValue(gitView);
    const map = harvest().Mutation;

    await map.ReactoryWorkspaceGitCreateBranch(
      {},
      { workspace: '/w/all.code-workspace', folder: 'App', name: 'feature/x', checkout: true, startPoint: 'main' },
      context,
    );
    await map.ReactoryWorkspaceGitCheckout(
      {},
      { workspace: '/w/all.code-workspace', folder: 'App', name: 'feature/x' },
      context,
    );
    await map.ReactoryWorkspaceGitDeleteBranch(
      {},
      {
        workspace: '/w/all.code-workspace',
        folder: 'App',
        name: 'feature/x',
        remote: 'origin',
        deleteRemote: true,
        force: true,
        credentialRef: 'github-pat',
      },
      context,
    );

    expect(workspaceService.gitCreateBranch).toHaveBeenCalledWith('/w/all.code-workspace', 'App', {
      name: 'feature/x',
      checkout: true,
      startPoint: 'main',
    });
    expect(workspaceService.gitCheckout).toHaveBeenCalledWith('/w/all.code-workspace', 'App', 'feature/x');
    expect(workspaceService.gitDeleteBranch).toHaveBeenCalledWith('/w/all.code-workspace', 'App', {
      name: 'feature/x',
      remote: 'origin',
      deleteRemote: true,
      force: true,
      credentialRef: 'github-pat',
    });
  });

  it('turns a refused git mutation into the union error arm, not a GraphQL error', async () => {
    workspaceService.gitPush.mockRejectedValue(
      new WorkspaceError('NON_FAST_FORWARD', 'The remote has commits this branch does not have — pull first', 'main'),
    );

    const result = await harvest().Mutation.ReactoryWorkspaceGitPush(
      {},
      { workspace: '/w/all.code-workspace', folder: 'App' },
      context,
    );

    expect(result).toEqual({
      __typename: 'ReactoryWorkspaceError',
      code: 'NON_FAST_FORWARD',
      message: 'The remote has commits this branch does not have — pull first',
      details: 'main',
    });
  });

  it('lets an unexpected git failure reject instead of becoming a refusal', async () => {
    workspaceService.gitPull.mockRejectedValue(new TypeError('boom'));

    await expect(
      harvest().Mutation.ReactoryWorkspaceGitPull(
        {},
        { workspace: '/w/all.code-workspace', folder: 'App' },
        context,
      ),
    ).rejects.toThrow(TypeError);
  });

  it('refuses a caller without USER or ADMIN before the service runs', () => {
    context.hasRole = jest.fn(() => false);

    expect(() => harvest().Query.ReactoryWorkspace({}, { workspace: '/w/a.code-workspace' }, context)).toThrow();
    expect(workspaceService.readWithGit).not.toHaveBeenCalled();
  });

  /* ------------------------------------------- item CRUD (WP-03, D5) */

  describe('item CRUD inside a workspace folder', () => {
    const args = {
      workspace: '/w/all.code-workspace',
      folder: './server',
      path: '.',
      name: 'notes.txt',
    };
    const view = { __typename: 'ReactoryWorkspace', id: '/w/all.code-workspace', folders: [] as unknown[] };

    it('passes ReactoryWorkspaceCreateFolder through to the service', () => {
      workspaceService.createFolder.mockReturnValue(view);

      const result = harvest().Mutation.ReactoryWorkspaceCreateFolder({}, args, context);

      expect(workspaceService.createFolder).toHaveBeenCalledWith(
        args.workspace,
        args.folder,
        args.path,
        args.name,
      );
      expect(result).toBe(view);
    });

    it('passes ReactoryWorkspaceCreateFile through with its content', () => {
      workspaceService.createFile.mockReturnValue(view);

      const result = harvest().Mutation.ReactoryWorkspaceCreateFile(
        {},
        { ...args, content: 'hello' },
        context,
      );

      expect(workspaceService.createFile).toHaveBeenCalledWith(
        args.workspace,
        args.folder,
        args.path,
        args.name,
        'hello',
      );
      expect(result).toBe(view);
    });

    it('passes ReactoryWorkspaceCreateFile through with no content', () => {
      workspaceService.createFile.mockReturnValue(view);

      harvest().Mutation.ReactoryWorkspaceCreateFile({}, args, context);

      expect(workspaceService.createFile).toHaveBeenCalledWith(
        args.workspace,
        args.folder,
        args.path,
        args.name,
        undefined,
      );
    });

    it('passes ReactoryWorkspaceRenameItem through to the service', () => {
      workspaceService.renameItem.mockReturnValue(view);

      const result = harvest().Mutation.ReactoryWorkspaceRenameItem(
        {},
        { workspace: args.workspace, folder: args.folder, path: 'old.txt', name: 'new.txt' },
        context,
      );

      expect(workspaceService.renameItem).toHaveBeenCalledWith(
        args.workspace,
        args.folder,
        'old.txt',
        'new.txt',
      );
      expect(result).toBe(view);
    });

    it('passes ReactoryWorkspaceDeleteItem through with its recursive flag', () => {
      workspaceService.deleteItem.mockReturnValue(view);

      const result = harvest().Mutation.ReactoryWorkspaceDeleteItem(
        {},
        { workspace: args.workspace, folder: args.folder, path: 'sub', recursive: true },
        context,
      );

      expect(workspaceService.deleteItem).toHaveBeenCalledWith(
        args.workspace,
        args.folder,
        'sub',
        true,
      );
      expect(result).toBe(view);
    });

    it('turns an item refusal into the union error arm', () => {
      workspaceService.deleteItem.mockImplementation(() => {
        throw new WorkspaceError('DIRECTORY_NOT_EMPTY', '/w/server/sub is not empty', '1 entry');
      });

      const result = harvest().Mutation.ReactoryWorkspaceDeleteItem(
        {},
        { workspace: args.workspace, folder: args.folder, path: 'sub' },
        context,
      );

      expect(result).toEqual({
        __typename: 'ReactoryWorkspaceError',
        code: 'DIRECTORY_NOT_EMPTY',
        message: '/w/server/sub is not empty',
        details: '1 entry',
      });
    });

    it('lets an unexpected item error through as an error, not as a refusal', () => {
      workspaceService.createFile.mockImplementation(() => {
        throw new TypeError('boom');
      });

      expect(() =>
        harvest().Mutation.ReactoryWorkspaceCreateFile({}, args, context),
      ).toThrow(TypeError);
    });

    it('refuses all four item mutations without USER or ADMIN, before the service runs', () => {
      context.hasRole = jest.fn(() => false);
      const map = harvest().Mutation;

      expect(() => map.ReactoryWorkspaceCreateFolder({}, args, context)).toThrow();
      expect(() => map.ReactoryWorkspaceCreateFile({}, args, context)).toThrow();
      expect(() => map.ReactoryWorkspaceRenameItem({}, args, context)).toThrow();
      expect(() => map.ReactoryWorkspaceDeleteItem({}, args, context)).toThrow();

      expect(workspaceService.createFolder).not.toHaveBeenCalled();
      expect(workspaceService.createFile).not.toHaveBeenCalled();
      expect(workspaceService.renameItem).not.toHaveBeenCalled();
      expect(workspaceService.deleteItem).not.toHaveBeenCalled();
    });

    it('is the only path to item CRUD: no legacy folder mutation is reachable from here (D5)', () => {
      const map = harvest().Mutation;

      // The legacy ReactoryCreateFolder / ReactoryDeleteFolder / ReactoryMoveItem
      // resolvers live in the ReactoryFile resolver, hard-code a folder under
      // APP_DATA_ROOT and are deliberately left alone. Nothing in this feature
      // may route through them.
      ['ReactoryCreateFolder', 'ReactoryDeleteFolder', 'ReactoryMoveItem'].forEach((name) => {
        expect(Object.keys(map)).not.toContain(name);
      });

      // `context.getService` is only ever asked for the workspace service.
      workspaceService.readWithGit.mockResolvedValue(view);
      workspaceService.createFile.mockReturnValue(view);
      harvest().Mutation.ReactoryWorkspaceCreateFile({}, args, context);

      expect(context.getService).toHaveBeenCalledWith(WORKSPACE_SERVICE_ID);
      expect(context.getService).not.toHaveBeenCalledWith('core.ReactoryFileService@1.0.0');
    });
  });
});
