jest.mock('../../models/ReactoryFeatureFlag', () => {
  // The service seeds through the mongoose model; in the unit pass that model
  // is the in-memory fake declared under support/.
  const support = require('./support/inMemoryFeatureFlagModel');
  return { __esModule: true, default: support.inMemoryFeatureFlagModel };
});

import fs from 'fs';
import path from 'path';

import {
  FeatureFlagCatalogueService,
  collectFeatureFlagDeclarations,
  featureFlagFqn,
  seedFeatureFlagCatalogue,
} from '../FeatureFlagCatalogueService';
import {
  inMemoryFeatureFlagModel,
  inMemoryFeatureFlagStore,
} from './support/inMemoryFeatureFlagModel';

/**
 * The workspace/git flag as `src/modules/reactory-core/index.ts` declares it
 * (WP-11). The panel offered nothing for it because the declaration was never
 * written to `reactory_feature_flags`.
 */
const workspaceGitDeclaration = {
  id: 'workspace-git',
  nameSpace: 'core',
  name: 'WorkspaceGit',
  version: '1.0.0',
  title: 'Workspace git operations (beta)',
  description: 'Gates the whole workspace-and-git feature (WP-11)',
  permissions: {
    viewer: ['USER', 'ADMIN'],
    editor: ['ADMIN'],
    admin: ['ADMIN'],
  },
  form: 'core.WorkflowEditorFeatureFlagForm@1.0.0',
};

const moduleWithFlags = (featureFlags: unknown, overrides: Record<string, unknown> = {}): any => ({
  id: 'test-module',
  nameSpace: 'test',
  name: 'TestModule',
  version: '1.0.0',
  priority: 10,
  featureFlags,
  ...overrides,
});

const coreModule = (featureFlags: unknown[]) =>
  moduleWithFlags(featureFlags, { id: 'reactory-core', nameSpace: 'core', name: 'ReactoryServer' });

beforeEach(() => {
  inMemoryFeatureFlagStore.reset();
});

describe('collectFeatureFlagDeclarations', () => {
  it('maps a module declaration straight onto the stored document', () => {
    const declarations = collectFeatureFlagDeclarations([coreModule([workspaceGitDeclaration])]);

    expect(declarations).toEqual([
      {
        nameSpace: 'core',
        name: 'WorkspaceGit',
        version: '1.0.0',
        title: 'Workspace git operations (beta)',
        description: 'Gates the whole workspace-and-git feature (WP-11)',
        permissions: {
          viewer: ['USER', 'ADMIN'],
          editor: ['ADMIN'],
          admin: ['ADMIN'],
        },
        form: 'core.WorkflowEditorFeatureFlagForm@1.0.0',
      },
    ]);
    expect(featureFlagFqn(declarations[0])).toBe('core.WorkspaceGit@1.0.0');
  });

  it('falls back to the module namespace, 1.0.0 and the name for what a declaration omits', () => {
    const declarations = collectFeatureFlagDeclarations([
      moduleWithFlags([{ name: 'Reports', title: '  ' }]),
    ]);

    expect(declarations).toEqual([
      {
        nameSpace: 'test',
        name: 'Reports',
        version: '1.0.0',
        title: 'Reports',
        permissions: { viewer: [], editor: [], admin: [] },
      },
    ]);
  });

  it('skips entries that cannot be referenced and keeps one declaration per FQN', () => {
    const declarations = collectFeatureFlagDeclarations([
      moduleWithFlags([
        { name: 'Shared', title: 'From the first module' },
        null,
        'not-an-object',
        { nameSpace: 'test' },
        { nameSpace: 'test', name: 'Shared', title: 'Shadowed duplicate' },
        { nameSpace: 'other', name: 'Other', version: '2.0.0', title: 'Other flag' },
      ]),
    ]);

    expect(declarations.map((declaration) => featureFlagFqn(declaration))).toEqual([
      'other.Other@2.0.0',
      'test.Shared@1.0.0',
    ]);
    expect(declarations[1].title).toBe('From the first module');
  });

  it('tolerates a module without flags and a missing module list', () => {
    expect(collectFeatureFlagDeclarations([moduleWithFlags(undefined)])).toEqual([]);
    expect(collectFeatureFlagDeclarations(null)).toEqual([]);
    expect(collectFeatureFlagDeclarations(undefined)).toEqual([]);
  });
});

describe('seedFeatureFlagCatalogue', () => {
  it('inserts a row per declared flag and reports what it did', async () => {
    const summary = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [
      coreModule([workspaceGitDeclaration]),
    ]);

    expect(summary).toEqual({ seeded: true, total: 1, inserted: 1, updated: 0, removed: 0 });
    expect(inMemoryFeatureFlagStore.keys()).toEqual(['core.WorkspaceGit@1.0.0']);
    expect(inMemoryFeatureFlagStore.docs[0]).toMatchObject({
      nameSpace: 'core',
      name: 'WorkspaceGit',
      version: '1.0.0',
      title: 'Workspace git operations (beta)',
      description: 'Gates the whole workspace-and-git feature (WP-11)',
      permissions: { viewer: ['USER', 'ADMIN'], editor: ['ADMIN'], admin: ['ADMIN'] },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0',
    });
  });

  it('is idempotent: a second run leaves the row count unchanged', async () => {
    const modules = [coreModule([workspaceGitDeclaration, { ...workspaceGitDeclaration, name: 'FormsEngineV5', id: 'forms-engine-v5' }])];

    await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, modules);
    const second = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, modules);

    expect(second).toEqual({ seeded: true, total: 2, inserted: 0, updated: 2, removed: 0 });
    expect(inMemoryFeatureFlagStore.docs).toHaveLength(2);
  });

  it('rewrites a declaration that changed instead of adding a second row', async () => {
    await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [coreModule([workspaceGitDeclaration])]);
    const summary = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [
      coreModule([{ ...workspaceGitDeclaration, title: 'Workspace git operations' }]),
    ]);

    expect(summary).toEqual({ seeded: true, total: 1, inserted: 0, updated: 1, removed: 0 });
    expect(inMemoryFeatureFlagStore.docs).toHaveLength(1);
    expect(inMemoryFeatureFlagStore.docs[0].title).toBe('Workspace git operations');
  });

  it('removes a flag no module declares any more and adds one that appears', async () => {
    await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [coreModule([workspaceGitDeclaration])]);

    const added = { ...workspaceGitDeclaration, id: 'forms-engine-v5', name: 'FormsEngineV5', title: 'Forms Engine v5' };
    const withNewFlag = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [
      coreModule([workspaceGitDeclaration, added]),
    ]);
    expect(withNewFlag).toEqual({ seeded: true, total: 2, inserted: 1, updated: 1, removed: 0 });
    expect(inMemoryFeatureFlagStore.keys()).toEqual([
      'core.FormsEngineV5@1.0.0',
      'core.WorkspaceGit@1.0.0',
    ]);

    const removed = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [coreModule([workspaceGitDeclaration])]);
    expect(removed).toEqual({ seeded: true, total: 1, inserted: 0, updated: 1, removed: 1 });
    expect(inMemoryFeatureFlagStore.keys()).toEqual(['core.WorkspaceGit@1.0.0']);
  });

  it('removes every row when no module declares a flag any more', async () => {
    await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [coreModule([workspaceGitDeclaration])]);

    const summary = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [coreModule([])]);

    expect(summary).toEqual({ seeded: true, total: 0, inserted: 0, updated: 0, removed: 1 });
    expect(inMemoryFeatureFlagStore.docs).toEqual([]);
  });

  it('leaves the catalogue untouched when no modules were loaded', async () => {
    await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [coreModule([workspaceGitDeclaration])]);
    const bulkWrite = jest.spyOn(inMemoryFeatureFlagModel, 'bulkWrite');
    const deleteMany = jest.spyOn(inMemoryFeatureFlagModel, 'deleteMany');

    expect(await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [])).toEqual({
      seeded: false, total: 0, inserted: 0, updated: 0, removed: 0,
    });
    expect(await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, null)).toEqual({
      seeded: false, total: 0, inserted: 0, updated: 0, removed: 0,
    });

    expect(bulkWrite).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(inMemoryFeatureFlagStore.keys()).toEqual(['core.WorkspaceGit@1.0.0']);
    bulkWrite.mockRestore();
    deleteMany.mockRestore();
  });
});

describe('FeatureFlagCatalogueService', () => {
  const context = (modules: unknown): any => ({
    modules,
    log: jest.fn(),
    error: jest.fn(),
    state: {},
  });

  it('seeds the catalogue from the modules the context loaded on startup', async () => {
    const ctx = context([coreModule([workspaceGitDeclaration])]);
    const service = new FeatureFlagCatalogueService({} as any, ctx);

    await service.onStartup();

    expect(inMemoryFeatureFlagStore.keys()).toEqual(['core.WorkspaceGit@1.0.0']);
    expect(ctx.log).toHaveBeenCalledWith(
      expect.stringContaining('Feature flag catalogue: 1 declared, 1 inserted'),
      expect.anything(),
      'info',
      'core.FeatureFlagCatalogueService',
    );
  });

  it('is safe to start twice', async () => {
    const service = new FeatureFlagCatalogueService({} as any, context([coreModule([workspaceGitDeclaration])]));

    await service.onStartup();
    await service.onStartup();

    expect(inMemoryFeatureFlagStore.docs).toHaveLength(1);
  });

  it('warns and changes nothing when the context has no modules', async () => {
    const ctx = context([]);
    const service = new FeatureFlagCatalogueService({} as any, ctx);

    await service.onStartup();

    expect(inMemoryFeatureFlagStore.docs).toEqual([]);
    expect(ctx.log).toHaveBeenCalledWith(
      expect.stringContaining('No modules on the context'),
      expect.anything(),
      'warning',
      'core.FeatureFlagCatalogueService',
    );
  });

  it('logs a failed seed and does not throw, so boot continues', async () => {
    const bulkWrite = jest
      .spyOn(inMemoryFeatureFlagModel, 'bulkWrite')
      .mockRejectedValue(new Error('mongo down'));
    const ctx = context([coreModule([workspaceGitDeclaration])]);
    const service = new FeatureFlagCatalogueService({} as any, ctx);

    await expect(service.onStartup()).resolves.toBeUndefined();

    expect(ctx.error).toHaveBeenCalledWith(
      expect.stringContaining('mongo down'),
      expect.any(Error),
      'core.FeatureFlagCatalogueService',
    );
    bulkWrite.mockRestore();
  });
});

/**
 * The declarations the core module really carries.
 *
 * The module index cannot be imported here (it pulls in every service, model and
 * resolver of the module, and the unit pass has no database), so its
 * `featureFlags` array literal is read from the source and evaluated as the
 * plain data it is. This is what makes the seeding assertions above more than a
 * fixture: it is the declaration the server loads at boot.
 */
const declareCoreFeatureFlags = (): unknown[] => {
  const source = fs.readFileSync(path.join(__dirname, '../../index.ts'), 'utf8');
  const start = source.indexOf('featureFlags: [');
  if (start < 0) throw new Error('core module index has no featureFlags array');
  const open = source.indexOf('[', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '[') depth += 1;
    else if (source[i] === ']') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) throw new Error('core module index featureFlags array is not closed');
  // eslint-disable-next-line no-new-func
  return new Function(`return ${source.slice(open, end + 1)}`)();
};

describe('the flags the core module declares', () => {
  it('seeds core.WorkspaceGit@1.0.0 with every field the panel needs', async () => {
    const declarations = collectFeatureFlagDeclarations([
      coreModule(declareCoreFeatureFlags()),
    ]);

    const workspaceGit = declarations.find(
      (declaration) => featureFlagFqn(declaration) === 'core.WorkspaceGit@1.0.0',
    );
    expect(workspaceGit).toMatchObject({
      nameSpace: 'core',
      name: 'WorkspaceGit',
      version: '1.0.0',
      title: 'Workspace git operations (beta)',
      permissions: { viewer: ['USER', 'ADMIN'], editor: ['ADMIN'], admin: ['ADMIN'] },
      form: 'core.WorkflowEditorFeatureFlagForm@1.0.0',
    });
    expect(workspaceGit.description).toEqual(expect.stringContaining('WP-11'));

    const summary = await seedFeatureFlagCatalogue(inMemoryFeatureFlagModel, [
      coreModule(declareCoreFeatureFlags()),
    ]);
    expect(summary.total).toBe(declarations.length);
    expect(inMemoryFeatureFlagStore.keys()).toContain('core.WorkspaceGit@1.0.0');
  });
});