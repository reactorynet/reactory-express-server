/**
 * WP-31: user-owned definitions in the runner, against the in-memory model.
 *
 * The shared scenarios live in `support/runnerScenarios.ts`; the same
 * scenarios run against a real MongoDB in `UserWorkflowDefinitions.mongo.test.ts`.
 * Below them: the settings, the start guards and the entry helpers.
 */
jest.mock('../../../../../logging', () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import logger from '../../../../../logging';
import { createInMemoryWorkflowDefinitionModel } from './support/inMemoryWorkflowDefinitionModel';
import { FakeDefinitionRunner, describeUserWorkflowDefinitions, safeYaml } from './support/runnerScenarios';
import { describeWorkflowPromotion } from './support/promotionScenarios';
import {
  DEFAULT_DEFINITION_SYNC_INTERVAL_MS,
  UserDefinitionsUnavailableError,
  UserWorkflowDefinitions,
  definitionSyncIntervalMs,
} from '../UserWorkflowDefinitions';
import {
  USER_WORKFLOW_NAMESPACE_PREFIX,
  isRetiredWorkflowEntry,
  isUserOwnedWorkflowEntry,
  looksUserOwnedWorkflowEntry,
  workflowBuildTier,
} from '../userWorkflowEntry';
import { USER_WORKFLOW_NAMESPACE_PREFIX as STORE_PREFIX } from '../WorkflowDefinitionStore';
import { USER_WORKFLOW_NAMESPACE_PREFIX as BUS_PREFIX } from '../../WorkflowRunner/busStart';
import { UserWorkflowStartError, assertUserWorkflowRunIdentity } from '../userWorkflowStart';
import { USER_WORKFLOW_PROBLEM_CODES, validateUserWorkflowDefinition } from '../userWorkflowValidation';
import { YamlStepRegistry } from '../../YamlFlow/steps/registry/YamlStepRegistry';

describeUserWorkflowDefinitions('UserWorkflowDefinitions (in-memory model)', () => {
  const model = createInMemoryWorkflowDefinitionModel();
  return { model, reset: async () => undefined, documents: async () => model.all() };
});

describeWorkflowPromotion('Promotion to the trusted tier (in-memory model)', () => {
  const model = createInMemoryWorkflowDefinitionModel();
  return { model, reset: async () => undefined, documents: async () => model.all() };
});

describe('definition sync interval', () => {
  it.each([
    [undefined, DEFAULT_DEFINITION_SYNC_INTERVAL_MS],
    ['', DEFAULT_DEFINITION_SYNC_INTERVAL_MS],
    ['abc', DEFAULT_DEFINITION_SYNC_INTERVAL_MS],
    ['-5', DEFAULT_DEFINITION_SYNC_INTERVAL_MS],
    ['0', 0],
    ['15000.7', 15000],
  ])('REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS=%p is %p', (value, expected) => {
    const env = value === undefined ? {} : { REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS: value };
    expect(definitionSyncIntervalMs(env as any)).toBe(expected);
  });

  it('defaults to 30 seconds', () => {
    expect(DEFAULT_DEFINITION_SYNC_INTERVAL_MS).toBe(30_000);
  });
});

describe('UserWorkflowDefinitions lifecycle', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('runs a pass every interval once started, and none after stop', async () => {
    jest.useFakeTimers();
    const loader = new UserWorkflowDefinitions(new FakeDefinitionRunner(), {
      model: createInMemoryWorkflowDefinitionModel() as any,
      syncIntervalMs: 1000,
      catalogRoot: null,
    });
    const sync = jest.spyOn(loader, 'sync');
    loader.start();
    await jest.advanceTimersByTimeAsync(999);
    expect(sync).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(sync).toHaveBeenCalledTimes(2);
    loader.stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('runs no periodic pass when the interval is 0', async () => {
    jest.useFakeTimers();
    const loader = new UserWorkflowDefinitions(new FakeDefinitionRunner(), {
      model: createInMemoryWorkflowDefinitionModel() as any,
      syncIntervalMs: 0,
      catalogRoot: null,
    });
    const sync = jest.spyOn(loader, 'sync');
    loader.start();
    await jest.advanceTimersByTimeAsync(10 * DEFAULT_DEFINITION_SYNC_INTERVAL_MS);
    expect(sync).not.toHaveBeenCalled();
  });

  it('does not stop the runner when the database is not connected, and does not query it', async () => {
    const model: any = createInMemoryWorkflowDefinitionModel();
    model.db = { readyState: 0 };
    const find = jest.spyOn(model, 'find');
    const loader = new UserWorkflowDefinitions(new FakeDefinitionRunner(), { model, syncIntervalMs: 0, catalogRoot: null });

    await expect(loader.loadAtStart()).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not loaded at start'));
    await expect(loader.sync()).rejects.toBeInstanceOf(UserDefinitionsUnavailableError);
    await expect(loader.refreshWorkflow('user-x', 'Flow')).rejects.toBeInstanceOf(UserDefinitionsUnavailableError);
    expect(find).not.toHaveBeenCalled();
  });
});

describe('registry entry helpers', () => {
  it('uses the namespace prefix of the store and of the bus guard', () => {
    expect(USER_WORKFLOW_NAMESPACE_PREFIX).toBe(STORE_PREFIX);
    expect(USER_WORKFLOW_NAMESPACE_PREFIX).toBe(BUS_PREFIX);
  });

  it('tells user-owned, user-looking and retired entries apart', () => {
    const user = { nameSpace: 'user-1', origin: 'user', ownerId: 'a' };
    expect(isUserOwnedWorkflowEntry(user)).toBe(true);
    expect(looksUserOwnedWorkflowEntry(user)).toBe(true);
    expect(isUserOwnedWorkflowEntry({ nameSpace: 'user-1' })).toBe(false);
    expect(looksUserOwnedWorkflowEntry({ nameSpace: 'user-1' })).toBe(true);
    expect(looksUserOwnedWorkflowEntry({ nameSpace: 'core', ownerId: 'a' })).toBe(true);
    expect(looksUserOwnedWorkflowEntry({ nameSpace: 'core', access: { ownerId: 'a' } })).toBe(true);
    expect(looksUserOwnedWorkflowEntry({ nameSpace: 'user' })).toBe(false);
    expect(looksUserOwnedWorkflowEntry({ nameSpace: 'core' })).toBe(false);
    expect(isRetiredWorkflowEntry({ ...user, retired: { reason: 'disabled', at: new Date() } })).toBe(true);
    expect(isRetiredWorkflowEntry({ ...user, retired: null })).toBe(false);
  });

  it('builds anything user-looking restricted, and leaves the platform default alone', () => {
    expect(workflowBuildTier({ nameSpace: 'user-1', origin: 'user' })).toBe('restricted');
    expect(workflowBuildTier({ nameSpace: 'user-1', origin: 'user', trustTier: 'trusted' } as any)).toBe('restricted');
    expect(workflowBuildTier({ nameSpace: 'user-1' })).toBe('restricted');
    expect(workflowBuildTier({ nameSpace: 'core' })).toBeUndefined();
    expect(workflowBuildTier({ nameSpace: 'core', trustTier: 'restricted' } as any)).toBeUndefined();
  });
});

describe('assertUserWorkflowRunIdentity', () => {
  const entry = { nameSpace: 'user-1', name: 'Flow', version: '1.0.0', origin: 'user', ownerId: '1', clientKey: 'tenant-a' };
  const codeOf = (fn: () => void): string | undefined => {
    try {
      fn();
      return undefined;
    } catch (error) {
      expect(error).toBeInstanceOf(UserWorkflowStartError);
      return (error as UserWorkflowStartError).code;
    }
  };

  it('lets a run with a user in the definition\'s client start', () => {
    expect(() => assertUserWorkflowRunIdentity(entry, { userId: 'u', partnerKey: 'tenant-a' })).not.toThrow();
  });

  it('refuses a run with no user', () => {
    expect(codeOf(() => assertUserWorkflowRunIdentity(entry, { partnerKey: 'tenant-a' }))).toBe('USER_WORKFLOW_NEEDS_USER');
    expect(codeOf(() => assertUserWorkflowRunIdentity(entry, { userId: '  ', partnerKey: 'tenant-a' }))).toBe('USER_WORKFLOW_NEEDS_USER');
    expect(codeOf(() => assertUserWorkflowRunIdentity(entry, undefined))).toBe('USER_WORKFLOW_NEEDS_USER');
  });

  it('refuses a run in another client', () => {
    expect(codeOf(() => assertUserWorkflowRunIdentity(entry, { userId: 'u', partnerKey: 'tenant-b' }))).toBe('USER_WORKFLOW_OTHER_CLIENT');
    expect(codeOf(() => assertUserWorkflowRunIdentity({ ...entry, clientKey: '' }, { userId: 'u', partnerKey: '' })))
      .toBe('USER_WORKFLOW_OTHER_CLIENT');
  });

  it('refuses an entry that looks user-owned but did not come from the store', () => {
    expect(codeOf(() => assertUserWorkflowRunIdentity({ nameSpace: 'user-1', name: 'F', version: '1.0.0' }, { userId: 'u' })))
      .toBe('USER_WORKFLOW_MALFORMED');
  });

  it('does nothing for a platform entry', () => {
    expect(() => assertUserWorkflowRunIdentity({ nameSpace: 'core', name: 'F', version: '1.0.0' }, undefined)).not.toThrow();
  });
});

describe('validateUserWorkflowDefinition', () => {
  const ownerId = 'a00000000000000000000001';
  const record = (overrides: Record<string, unknown> = {}): any => ({
    _id: 'd00000000000000000000001',
    nameSpace: `user-${ownerId}`,
    name: 'Flow',
    version: '1.0.0',
    status: 'published',
    ownerId,
    clientId: 'c00000000000000000000001',
    clientKey: 'tenant-a',
    yaml: safeYaml().replace('nameSpace: ignored', `nameSpace: user-${ownerId}`).replace('name: ignored', 'name: Flow'),
    ...overrides,
  });
  const registry = new YamlStepRegistry();

  it('accepts a definition of safe steps', () => {
    const result = validateUserWorkflowDefinition(record(), registry);
    expect(result.ok).toBe(true);
  });

  it('refuses YAML that names another workflow than the document', () => {
    const result = validateUserWorkflowDefinition(record({ version: '1.0.1' }), registry);
    expect(result).toMatchObject({ ok: false, problems: [{ code: USER_WORKFLOW_PROBLEM_CODES.IDENTITY_MISMATCH }] });
  });

  it('refuses YAML that does not parse', () => {
    const result = validateUserWorkflowDefinition(record({ yaml: 'steps: [' }), registry);
    expect(result.ok).toBe(false);
    expect((result as any).problems[0].code).toBe(USER_WORKFLOW_PROBLEM_CODES.INVALID_DEFINITION);
  });

  it.each([
    ['an owner that is not an ObjectId', { ownerId: 'x' }],
    ['a namespace that is not the owner\'s', { nameSpace: 'core' }],
    ['an invalid name', { name: '1bad' }],
    ['no version', { version: null }],
    ['no client key', { clientKey: '' }],
    ['a client id that is not an ObjectId', { clientId: 'tenant-a' }],
  ])('refuses a document with %s', (_label, overrides) => {
    const result = validateUserWorkflowDefinition(record(overrides), registry);
    expect(result.ok).toBe(false);
    expect((result as any).problems.every((problem: any) => problem.code === USER_WORKFLOW_PROBLEM_CODES.NOT_A_STORE_DOCUMENT)).toBe(true);
  });
});

describe('refreshing sharing settings (WP-32)', () => {
  it('applies a sharing change written in the same millisecond as the publish', async () => {
    const owner = 'a50000000000000000000001';
    const runner = new FakeDefinitionRunner();
    const fixed = new Date(Date.UTC(2026, 11, 13, 9, 0, 0));
    // A clock that never moves: publish and the sharing change carry the same updatedAt.
    const definitions = new UserWorkflowDefinitions(runner, {
      model: createInMemoryWorkflowDefinitionModel() as any, now: () => fixed, syncIntervalMs: 0, catalogRoot: null,
    });
    const store = definitions.getStore();
    await store.createDraft({ ownerId: owner, clientId: 'ca5000000000000000000000', clientKey: 'client-a', name: 'Shared', yaml: safeYaml() });
    const { definition } = await store.publish({ ownerId: owner, name: 'Shared' });
    await definitions.registerPublished(definition);
    const id = `${USER_WORKFLOW_NAMESPACE_PREFIX}${owner}.Shared@1.0.0`;
    expect(runner.entry(id)?.access?.visibility).toBe('private');

    await store.setAccess({ ownerId: owner, name: 'Shared' }, { visibility: 'shared', users: ['a50000000000000000000002'] });
    const results = await definitions.refreshWorkflow(`${USER_WORKFLOW_NAMESPACE_PREFIX}${owner}`, 'Shared');
    expect(results).toEqual([{ id, change: 'updated' }]);
    expect(runner.entry(id)?.access).toMatchObject({ visibility: 'shared', users: ['a50000000000000000000002'] });
    // Nothing changed since: unchanged.
    expect(await definitions.refreshWorkflow(`${USER_WORKFLOW_NAMESPACE_PREFIX}${owner}`, 'Shared')).toEqual([{ id, change: 'unchanged' }]);
  });
});
