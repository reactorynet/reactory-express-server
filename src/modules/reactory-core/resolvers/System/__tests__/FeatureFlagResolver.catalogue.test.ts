const mockFind = jest.fn();

jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../../../models/ReactoryFeatureFlag', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockFind(...args),
  },
}));

import { FeatureFlagResolver } from '../FeatureFlagResolver';

/**
 * The rows the startup seed writes to `reactory_feature_flags`, in the shape
 * the mongoose model returns (lean documents).
 */
const seededRows = [
  {
    _id: '65a000000000000000000001',
    nameSpace: 'core',
    name: 'WorkspaceGit',
    version: '1.0.0',
    title: 'Workspace git operations (beta)',
    description: 'Gates the whole workspace-and-git feature (WP-11)',
    permissions: { viewer: ['USER', 'ADMIN'], editor: ['ADMIN'], admin: ['ADMIN'] },
    form: 'core.WorkflowEditorFeatureFlagForm@1.0.0',
  },
];

const contextWithRoles = (roles: string[]): any => ({
  log: jest.fn(),
  user: { _id: 'user-1' },
  hasRole: (role: string) => roles.includes(role),
});

const catalogueQuery = (context: unknown) =>
  new FeatureFlagResolver().featureFlagCatalogue({}, {}, context as any);

describe('FeatureFlagResolver.ReactoryFeatureFlagCatalogue', () => {
  beforeEach(() => {
    mockFind.mockReset();
    mockFind.mockReturnValue({
      lean: () => ({ exec: async () => seededRows }),
    });
  });

  it('returns the seeded catalogue rows to an ADMIN', async () => {
    const rows = await catalogueQuery(contextWithRoles(['ADMIN']));

    expect(rows).toEqual(seededRows);
    expect(mockFind).toHaveBeenCalledWith({});
  });

  it('still refuses a user without the ADMIN role', () => {
    // `@roles` denies before the query runs, and the denial is thrown, not
    // returned, so the model is never touched.
    expect(() => catalogueQuery(contextWithRoles(['USER']))).toThrow(
      /does not have permissions to execute featureFlagCatalogue/,
    );
    expect(mockFind).not.toHaveBeenCalled();
  });
});
