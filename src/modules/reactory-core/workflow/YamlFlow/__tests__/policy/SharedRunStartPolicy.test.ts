/**
 * What a shared run may start (WP-35): the operator's mark on platform
 * workflows, where it is read and where it is refused, the reader on registry
 * entries, the run-time target check, and the save-time literal targets.
 *
 * Also pins that `invoke_workflow` is the only way a restricted run starts
 * another workflow: no other safe core step reaches the workflow service, and
 * `service_invoke` reaches no service method until one is allowed.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  SHARED_RUN_START_FIELD,
  findLiteralInvokeTargets,
  invokeTargetOwnerOnlyMessage,
  sharedRunStartMarkPaths,
  yamlMarksSharedRunStart,
} from '../../policy/SharedRunStartPolicy';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import {
  isServiceMethodAllowedForRestrictedWorkflows,
  listServiceMethodsAllowedForRestrictedWorkflows,
} from '../../policy/ServiceInvokeAllowlist';
import {
  clearWorkflowFileRolesCache,
  startableFromSharedRuns,
} from '../../../../services/Workflow/workflowAccess';
import { assertSharedRunMayStartTarget, sharedRunMayStartTarget } from '../../../../services/Workflow/sharedRunStarts';

const marked = (value: unknown) => ({ metadata: { security: { [SHARED_RUN_START_FIELD]: value } } });

describe('the shared-run start mark', () => {
  it('is named startFromSharedRuns', () => {
    expect(SHARED_RUN_START_FIELD).toBe('startFromSharedRuns');
  });

  it('marks a YAML definition only when metadata.security.startFromSharedRuns is true', () => {
    expect(yamlMarksSharedRunStart(marked(true))).toBe(true);
    for (const value of [false, 'true', 'yes', 1, null, undefined, {}, [true]]) {
      expect(yamlMarksSharedRunStart(marked(value))).toBe(false);
    }
    expect(yamlMarksSharedRunStart({ [SHARED_RUN_START_FIELD]: true })).toBe(false);
    expect(yamlMarksSharedRunStart({ metadata: { [SHARED_RUN_START_FIELD]: true } })).toBe(false);
    expect(yamlMarksSharedRunStart({ metadata: { security: 'startFromSharedRuns' } })).toBe(false);
    for (const value of [null, undefined, 'text', 3, []] as unknown[]) expect(yamlMarksSharedRunStart(value)).toBe(false);
  });

  it('is found, with any value, at the top level, in metadata and in metadata.security', () => {
    expect(sharedRunStartMarkPaths(marked(false))).toEqual(['metadata.security.startFromSharedRuns']);
    expect(sharedRunStartMarkPaths({ startFromSharedRuns: 'yes', metadata: { startFromSharedRuns: 1, security: { startFromSharedRuns: null } } }))
      .toEqual(['startFromSharedRuns', 'metadata.startFromSharedRuns', 'metadata.security.startFromSharedRuns']);
    expect(sharedRunStartMarkPaths({ metadata: { security: { roles: ['USER'] } } })).toEqual([]);
    expect(sharedRunStartMarkPaths('startFromSharedRuns: true')).toEqual([]);
  });
});

describe('startableFromSharedRuns on registry entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp35-mark-'));
  const file = (name: string, body: string) => {
    const location = path.join(dir, `${name}.yaml`);
    fs.writeFileSync(location, body, 'utf8');
    return location;
  };
  const yamlEntry = (extra: Record<string, unknown> = {}) => ({
    nameSpace: 'test', name: 'Marked', version: '1.0.0', category: 'workflow', workflowType: 'YAML', ...extra,
  });

  beforeEach(() => clearWorkflowFileRolesCache());
  afterAll(() => (fs as any).rmSync(dir, { recursive: true, force: true }));

  it('reads the mark on a code registration, in a parsed YAML definition, and in a catalog file', () => {
    expect(startableFromSharedRuns({ nameSpace: 'test', name: 'Code', version: '1.0.0', category: 'workflow', startFromSharedRuns: true } as any)).toBe(true);
    expect(startableFromSharedRuns(yamlEntry({ props: { steps: [], ...marked(true) } }) as any)).toBe(true);
    const location = file('marked', 'nameSpace: test\nname: Marked\nversion: 1.0.0\nmetadata:\n  security:\n    startFromSharedRuns: true\nsteps: []\n');
    expect(startableFromSharedRuns(yamlEntry({ location }) as any)).toBe(true);
  });

  it('reads no mark from an unmarked, malformed, or unreadable definition', () => {
    expect(startableFromSharedRuns({ nameSpace: 'test', name: 'Code', version: '1.0.0', category: 'workflow' } as any)).toBe(false);
    expect(startableFromSharedRuns({ nameSpace: 'test', name: 'Code', version: '1.0.0', startFromSharedRuns: 'true' } as any)).toBe(false);
    expect(startableFromSharedRuns(yamlEntry({ props: { steps: [], ...marked('yes') } }) as any)).toBe(false);
    expect(startableFromSharedRuns(yamlEntry({ location: file('unmarked', 'nameSpace: test\nsteps: []\n') }) as any)).toBe(false);
    expect(startableFromSharedRuns(yamlEntry({ location: file('broken', 'metadata: [unclosed\n') }) as any)).toBe(false);
    expect(startableFromSharedRuns(yamlEntry({ location: path.join(dir, 'missing.yaml') }) as any)).toBe(false);
    expect(startableFromSharedRuns(null)).toBe(false);
    expect(startableFromSharedRuns(undefined)).toBe(false);
  });

  it('ignores the mark on anything that is, or looks, user-owned', () => {
    const owner = 'a80000000000000000000001';
    const props = { steps: [] as unknown[], ...marked(true) };
    for (const entry of [
      yamlEntry({ origin: 'user', ownerId: owner, clientKey: 'tenant-a', props, startFromSharedRuns: true }),
      yamlEntry({ nameSpace: `user-${owner}`, props, startFromSharedRuns: true }),
      yamlEntry({ ownerId: owner, props }),
      yamlEntry({ access: { ownerId: owner }, props }),
    ]) {
      expect(startableFromSharedRuns(entry as any)).toBe(false);
    }
  });

  it('ignores the mark on a hidden entry', () => {
    const owner = 'a80000000000000000000001';
    expect(startableFromSharedRuns(yamlEntry({ props: { steps: [], ...marked(true) }, retired: { reason: 'disabled', at: new Date() } }) as any)).toBe(false);
    expect(sharedRunMayStartTarget(yamlEntry({
      nameSpace: `user-${owner}`, origin: 'user', ownerId: owner, clientKey: 'tenant-a', retired: { reason: 'deleted', at: new Date() },
    }) as any)).toBe(false);
  });
});

describe('assertSharedRunMayStartTarget', () => {
  const owner = 'a80000000000000000000001';
  const userOwned = { nameSpace: `user-${owner}`, name: 'Mine', version: '1.0.0', origin: 'user', ownerId: owner, clientKey: 'tenant-a' };
  const markedPlatform = { nameSpace: 'test', name: 'Marked', version: '1.0.0', category: 'workflow', startFromSharedRuns: true };
  const unmarked = { nameSpace: 'test', name: 'Open', version: '1.0.0', category: 'workflow' };
  const check = (target: any, workflowId: string, mayView: boolean) => assertSharedRunMayStartTarget({
    workflowId, version: '1.0.0', target, starterMayView: async () => mayView,
  });
  const failure = async (promise: Promise<void>): Promise<Error> => {
    try {
      await promise;
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected a refusal');
  };

  it('lets a shared run start a user-owned workflow or a marked platform workflow', async () => {
    await expect(check(userOwned, `user-${owner}.Mine@1.0.0`, false)).resolves.toBeUndefined();
    await expect(check(markedPlatform, 'test.Marked@1.0.0', false)).resolves.toBeUndefined();
  });

  it('tells a starter who may view an unmarked target why it is refused', async () => {
    const error = await failure(check(unmarked, 'test.Open@1.0.0', true));
    expect(error.message).toMatch(/^Workflow test\.Open@1\.0\.0 cannot be started from this run: .*platform workflows an operator marked as safe to start from shared runs$/);
  });

  it('answers anyone else as for an unknown workflow, whether the target is unmarked or missing', async () => {
    const hidden = await failure(check(unmarked, 'test.Open@1.0.0', false));
    const missing = await failure(check(undefined, 'test.Open@1.0.0', false));
    const missingButViewable = await failure(check(undefined, 'test.Open@1.0.0', true));
    expect(hidden.message).toBe('Workflow not registered: id="test.Open@1.0.0" version="1.0.0"');
    expect(missing.message).toBe(hidden.message);
    expect(missingButViewable.message).toBe(hidden.message);
    expect(hidden.constructor).toBe(missing.constructor);
  });
});

describe('literal invoke_workflow targets in a definition', () => {
  it('finds literal targets, nested ones included, as the step resolves them', () => {
    const definition = {
      steps: [
        { id: 'a', type: 'invoke_workflow', config: { workflowId: 'test.Open@1.0.0' } },
        { id: 'b', type: 'invoke_workflow', config: { workflowNameSpace: 'test', workflowName: 'Split' } },
        { id: 'c', type: 'invoke_workflow', config: { workflowNameSpace: 'test', workflowName: 'Split', workflowVersion: '2.0.0' } },
        { id: 'd', type: 'invoke_workflow', config: { workflowId: '${input.target}' } },
        { id: 'e', type: 'invoke_workflow', config: { workflowNameSpace: '${input.ns}', workflowName: 'Split' } },
        { id: 'f', type: 'invoke_workflow', config: { workflowNameSpace: 'test', workflowName: 'Split', workflowVersion: '${input.v}' } },
        { id: 'g', type: 'log', config: { message: 'test.Open@1.0.0' } },
        {
          id: 'loop',
          type: 'for_each',
          config: { items: '${input.items}', steps: [{ id: 'inner', type: 'invoke_workflow', config: { workflowId: 'test.Inner@1.0.0' } }] },
        },
      ],
    };
    expect(findLiteralInvokeTargets(definition).map((t) => [t.stepId, t.workflowId])).toEqual([
      ['a', 'test.Open@1.0.0'],
      ['b', 'test.Split@1.0.0'],
      ['c', 'test.Split@2.0.0'],
      ['inner', 'test.Inner@1.0.0'],
    ]);
    const inner = findLiteralInvokeTargets(definition).find((t) => t.stepId === 'inner')!;
    expect(inner.path).toMatch(/^steps\[loop\]\..*\[inner\]$/);
    expect(invokeTargetOwnerOnlyMessage(inner)).toMatch(/^Step "inner" at .*: test\.Inner@1\.0\.0 starts only in runs you start yourself\./);
    expect(findLiteralInvokeTargets(null)).toEqual([]);
    expect(findLiteralInvokeTargets({ steps: 'nope' })).toEqual([]);
  });
});

describe('invoke_workflow is the only way a restricted run starts another workflow', () => {
  const registry = new YamlStepRegistry();
  const safeTypes = registry.getRegisteredSteps().filter((type) => registry.getStepTrust(type) === 'safe');
  /** The constructor and every method of the step class and the classes it extends. */
  const sourceOf = (type: string): string => {
    const parts: string[] = [];
    let current: any = registry.getStepClass(type);
    while (current && current !== Function.prototype && current !== Object) {
      parts.push(String(current));
      const prototype = current.prototype || {};
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
        for (const fn of [descriptor?.value, descriptor?.get, descriptor?.set]) {
          if (typeof fn === 'function' && fn !== current) parts.push(String(fn));
        }
      }
      current = Object.getPrototypeOf(current);
    }
    return parts.join('\n');
  };

  it('has the core safe steps it had when this rule was written', () => {
    // A new safe step is a reviewed decision; add it here once it is checked
    // against this rule.
    expect([...safeTypes].sort()).toEqual([
      'api_call', 'condition', 'data_transformation', 'delay', 'end', 'for_each', 'invoke_workflow', 'join', 'log',
      'parallel', 'saga', 'service_invoke', 'set_variable', 'start', 'task', 'todo', 'validation', 'while',
    ]);
  });

  it('reaches the workflow service from invoke_workflow only, and any service from service_invoke only', () => {
    expect(sourceOf('log')).toContain('function BaseYamlStep');
    for (const type of safeTypes) {
      const source = sourceOf(type);
      if (type === 'invoke_workflow') {
        expect(source).toMatch(/startWorkflow/);
        continue;
      }
      expect({ type, startsWorkflows: /startWorkflow|raiseWorkFlowEvent|onWorkflowEvent/.test(source) }).toEqual({ type, startsWorkflows: false });
      if (type !== 'service_invoke') {
        expect({ type, getsServices: /getService/.test(source) }).toEqual({ type, getsServices: false });
      }
    }
  });

  it('lets service_invoke reach no service method until one is allowed', () => {
    expect(listServiceMethodsAllowedForRestrictedWorkflows()).toEqual([]);
    expect(isServiceMethodAllowedForRestrictedWorkflows('core.ReactoryWorkflowService@1.0.0', 'startWorkflow')).toBe(false);
  });
});
