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
      defaultRoot: jest.fn(),
      create: jest.fn(),
      addFolder: jest.fn(),
      removeFolder: jest.fn(),
      deleteWorkspace: jest.fn(),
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

    expect(Object.keys(map.Query).sort()).toEqual(['ReactoryWorkspace', 'ReactoryWorkspaceDefaultRoot']);
    expect(Object.keys(map.Mutation).sort()).toEqual([
      'ReactoryAddWorkspaceFolder',
      'ReactoryCreateWorkspace',
      'ReactoryDeleteWorkspace',
      'ReactoryRemoveWorkspaceFolder',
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

  it('reads a workspace through core.ReactoryWorkspaceService@1.0.0', () => {
    const view = { __typename: 'ReactoryWorkspace', id: '/w/a.code-workspace', folders: [] as unknown[] };
    workspaceService.read.mockReturnValue(view);

    const result = harvest().Query.ReactoryWorkspace({}, { workspace: '/w/a.code-workspace', refresh: true }, context);

    expect(context.getService).toHaveBeenCalledWith(WORKSPACE_SERVICE_ID);
    expect(workspaceService.read).toHaveBeenCalledWith('/w/a.code-workspace');
    expect(result).toBe(view);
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

  it('reports no details when the refusal has none', () => {
    workspaceService.read.mockImplementation(() => {
      throw new WorkspaceError('WORKSPACE_NOT_FOUND', 'No workspace file there');
    });

    const result = harvest().Query.ReactoryWorkspace({}, { workspace: '/nope.code-workspace' }, context);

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

  it('refuses a caller without USER or ADMIN before the service runs', () => {
    context.hasRole = jest.fn(() => false);

    expect(() => harvest().Query.ReactoryWorkspace({}, { workspace: '/w/a.code-workspace' }, context)).toThrow();
    expect(workspaceService.read).not.toHaveBeenCalled();
  });
});
