/**
 * Trust tiers on a real workflow-es host.
 *
 * A definition built `restricted` may run only safe steps. These tests build
 * definitions both ways, run them on an in-memory engine and pin that:
 *
 *   1. a privileged step in a restricted definition is refused when reached: the
 *      run is terminated with a recorded reason, and the step never executes,
 *      wherever it is nested;
 *   2. a privileged structural step (wait_event) is refused without its
 *      expression ever being evaluated or its children run, and condition,
 *      for_each and while use the safe evaluator, which refuses an expression
 *      with side effects before evaluating anything;
 *   3. the refusal is not retried and cannot be skipped with continueOnError;
 *   4. the tier comes from the build, never from instance data;
 *   5. a restricted run cannot read the server's process.env through templates,
 *      but still reads the instance env;
 *   6. the same definitions built trusted (the default) behave as before.
 */

const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

/** Instance log lines, captured from the per-instance log manager. */
const mockInstanceLog: Array<{ instanceId: string; level: string; message: string; meta?: any }> = [];
jest.mock('@reactory/server-modules/reactory-core/workflow/InstanceResourceManager', () => {
  const registry = new Map<string, any>();
  class InstanceResourceManager {
    constructor(_ns: string, _name: string, _version: string, private readonly instanceId: string) {}
    static register(id: string, manager: any) {
      registry.set(id, manager);
    }
    static forInstance(id: string) {
      return registry.get(id) || null;
    }
    static unregister(id: string) {
      registry.delete(id);
    }
    private write(level: string, message: string, meta?: any) {
      mockInstanceLog.push({ instanceId: this.instanceId, level, message, meta });
    }
    debug(message: string, meta?: any) { this.write('debug', message, meta); }
    info(message: string, meta?: any) { this.write('info', message, meta); }
    warn(message: string, meta?: any) { this.write('warn', message, meta); }
    error(message: string, meta?: any) { this.write('error', message, meta); }
    async close() {
      registry.delete(this.instanceId);
    }
  }
  return { __esModule: true, InstanceResourceManager };
});

import {
  configureWorkflow,
  MemoryPersistenceProvider,
  WorkflowInstance,
} from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import { WorkflowTrustTier } from '../../types/StepTrust';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;
/** workflow-es PointerStatus.Failed */
const POINTER_FAILED = 6;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const SERVER_SECRET_NAME = 'WP20_ENGINE_SERVER_SECRET';
const SERVER_SECRET_VALUE = 'server-only-value-7f3a';

/** Every execution of a probe step, in order. */
const runs: string[] = [];

/** A module step registered without a trust level: privileged. */
class PrivilegedProbe extends BaseYamlStep {
  public readonly stepType = 'test_trust_privileged';

  protected async executeStep(_context: StepExecutionContext): Promise<StepExecutionResult> {
    runs.push(this.id);
    return { success: true, outputs: { ran: true }, metadata: {} };
  }
}

/** A module step registered as safe. */
class SafeProbe extends BaseYamlStep {
  public readonly stepType = 'test_trust_safe';

  protected async executeStep(_context: StepExecutionContext): Promise<StepExecutionResult> {
    runs.push(this.id);
    return { success: true, outputs: { ran: true }, metadata: {} };
  }
}

function registry(): YamlStepRegistry {
  const r = new YamlStepRegistry();
  r.registerStep('test_trust_privileged', PrivilegedProbe as any, {}, undefined, 'module');
  r.registerStep('test_trust_safe', SafeProbe as any, { trust: 'safe' }, undefined, 'module');
  return r;
}

const safe = (id: string, extra: Record<string, any> = {}) => ({ id, type: 'test_trust_safe', config: {}, ...extra });
const privileged = (id: string, extra: Record<string, any> = {}) => ({
  id,
  type: 'test_trust_privileged',
  config: {},
  ...extra,
});

function definition(name: string, steps: any[]) {
  return { nameSpace: 'test', name, version: '1.0.0', steps };
}

function freshData(extra: Record<string, any> = {}) {
  return { inputs: {}, variables: {}, stepResults: {}, env: {}, outputs: {}, ...extra };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function runToEnd(persistence: MemoryPersistenceProvider, id: string): Promise<WorkflowInstance> {
  let instance: WorkflowInstance | undefined;
  await waitFor(
    async () => {
      instance = await persistence.getWorkflowInstance(id);
      return !!instance && [COMPLETE, TERMINATED, DEAD_LETTERED].includes(instance.status);
    },
    20000,
    `instance ${id} to finish`,
  );
  return instance!;
}

describe('trust tiers on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;

  beforeEach(() => {
    runs.length = 0;
    mockInstanceLog.length = 0;
    delete (globalThis as any).__wp20Evaluated;
    process.env[SERVER_SECRET_NAME] = SERVER_SECRET_VALUE;
    mockContextFactory.mockReset();
    clearWorkflowContextCache();
    persistence = new MemoryPersistenceProvider();
    configureYamlFlowRuntime({ registry: registry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
    delete process.env[SERVER_SECRET_NAME];
    delete (globalThis as any).__wp20Evaluated;
  });

  async function start(def: any, tier: WorkflowTrustTier | undefined, data: any = freshData()): Promise<string> {
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(tier === undefined ? buildYamlWorkflowClass(def) : buildYamlWorkflowClass(def, tier));
    await host.start();
    return host.startWorkflow(engineWorkflowId(def), def.version, data);
  }

  function expectRefused(instance: WorkflowInstance, stepId: string, stepType: string) {
    expect(instance.status).toBe(TERMINATED);
    const termination = (instance.data as any).__reactory.termination;
    expect(termination).toMatchObject({ code: 'cancelled', source: 'step' });
    expect(termination.message).toBe(
      `Step "${stepId}" (${stepType}) was refused: the "${stepType}" step type is privileged and cannot run in a restricted workflow`,
    );
    expect(instance.completeTime).toBeTruthy();
    expect((instance.data as any).__errors).toEqual([
      expect.objectContaining({ stepId, message: termination.message }),
    ]);
    const failed = instance.executionPointers.filter((p: any) => p.status === POINTER_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0].stepName).toBe(stepId);
    const errors = mockInstanceLog.filter((line) => line.instanceId === instance.id && line.level === 'error');
    expect(errors).toEqual([
      expect.objectContaining({ message: `${termination.message}. The workflow run is terminated.` }),
    ]);
  }

  describe('a privileged step in a restricted definition', () => {
    const linear = () =>
      definition('linear', [
        safe('first'),
        privileged('second', { dependsOn: ['first'] }),
        safe('third', { dependsOn: ['second'] }),
      ]);

    it('is refused when reached: the run terminates and the step never executes', async () => {
      const id = await start(linear(), 'restricted');
      const instance = await runToEnd(persistence, id);

      expectRefused(instance, 'second', 'test_trust_privileged');
      expect(runs).toEqual(['first']);
      // Refused before any identity or context work for the step.
      expect(mockContextFactory).not.toHaveBeenCalled();
    });

    it('runs in full when the same definition is trusted (the default)', async () => {
      const id = await start(linear(), undefined);
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['first', 'second', 'third']);
      expect((instance.data as any).__reactory?.termination).toBeUndefined();
    });

    it('runs in full when the definition is built trusted explicitly', async () => {
      const id = await start(linear(), 'trusted');
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['first', 'second', 'third']);
    });

    it.each([
      [
        'a parallel branch',
        [{ id: 'fan', type: 'parallel', config: { branches: [{ name: 'left', steps: [safe('a')] }, { name: 'right', steps: [privileged('nested')] }] } }],
      ],
      [
        'a saga body',
        [{ id: 'tx', type: 'saga', config: { steps: [safe('a'), privileged('nested', { dependsOn: ['a'] })] } }],
      ],
    ])('is refused when nested in %s', async (_label, steps) => {
      const id = await start(definition('nested', steps), 'restricted');
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(TERMINATED);
      expect((instance.data as any).__reactory.termination.message).toContain('Step "nested" (test_trust_privileged) was refused');
      expect(runs).not.toContain('nested');
    });

    it('is not retried, even with a retry policy', async () => {
      const def = definition('retry', [privileged('only', { retryPolicy: { maxAttempts: 5, initialDelay: 1 } })]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(TERMINATED);

      // Give a due retry every chance to happen: two poll intervals.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      const after = await persistence.getWorkflowInstance(id);
      expect(after.status).toBe(TERMINATED);
      expect(runs).toEqual([]);
      expect((after.data as any).__errors).toHaveLength(1);
    });

    it('cannot be skipped with continueOnError', async () => {
      const def = definition('skip', [privileged('first', { continueOnError: true }), safe('after', { dependsOn: ['first'] })]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);

      expectRefused(instance, 'first', 'test_trust_privileged');
      expect(runs).toEqual([]);
    });

    it('is refused for a core privileged step too', async () => {
      const def = definition('core', [{ id: 'shell', type: 'cli_command', config: { command: 'echo should-not-run' } }]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);

      expectRefused(instance, 'shell', 'cli_command');
      expect((instance.data as any).stepResults.shell).toBeUndefined();
    });

    it('is refused for a step type that is not registered', async () => {
      const def = definition('unknown', [{ id: 'odd', type: 'no_such_step_type', config: {} }]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(TERMINATED);
      expect((instance.data as any).__reactory.termination.message).toBe(
        'Step "odd" (no_such_step_type) was refused: the "no_such_step_type" step type is not registered, so it cannot run in a restricted workflow',
      );
    });
  });

  describe('a structural step in a restricted definition', () => {
    // Each expression would set a global if it were evaluated.
    const EVALUATED = '${(globalThis.__wp20Evaluated = true)}';
    const structural: Array<[string, any, string]> = [
      ['condition', { id: 'gate', type: 'condition', config: { condition: EVALUATED, thenSteps: [safe('child')], elseSteps: [safe('other')] } }, 'assignment is not allowed'],
      ['for_each', { id: 'gate', type: 'for_each', config: { items: '${(globalThis.__wp20Evaluated = true, [1, 2])}', steps: [safe('child')] } }, 'the comma operator is not allowed'],
      ['while', { id: 'gate', type: 'while', config: { condition: '${(globalThis.__wp20Evaluated = true, false)}', steps: [safe('child')] } }, 'the comma operator is not allowed'],
    ];

    it('refuses wait_event, which stays privileged, without evaluating its key', async () => {
      const step = { id: 'gate', type: 'wait_event', config: { eventName: 'go', eventKey: '${(globalThis.__wp20Evaluated = true, "k")}' } };
      const def = definition('structural-wait_event', [safe('before'), { ...step, dependsOn: ['before'] }]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);

      expectRefused(instance, 'gate', 'wait_event');
      expect((globalThis as any).__wp20Evaluated).toBeUndefined();
      expect(runs).toEqual(['before']);
    });

    it.each(structural)('interprets %s with the safe evaluator, which refuses the expression without evaluating it', async (type, step, detail) => {
      const def = definition(`structural-${type}`, [safe('before'), { ...step, dependsOn: ['before'] }]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(TERMINATED);
      const termination = (instance.data as any).__reactory.termination;
      expect(termination).toMatchObject({ code: 'cancelled', source: 'step' });
      expect(termination.message).toBe(`Step "gate" (${type}) failed: Expression refused: ${detail}`);
      expect((globalThis as any).__wp20Evaluated).toBeUndefined();
      expect(runs).toEqual(['before']);
    });

    it('interprets the same condition structurally when trusted (unchanged)', async () => {
      const [, step] = structural[0];
      const id = await start(definition('structural-trusted', [step]), undefined);
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      expect((globalThis as any).__wp20Evaluated).toBe(true);
      expect(runs).toEqual(['child']);
    });
  });

  describe('the tier', () => {
    it('comes from the build: instance data claiming trusted does not lift a restriction', async () => {
      const data = freshData({
        trustTier: 'trusted',
        tier: 'trusted',
        __trustTier: 'trusted',
        __workflow: { id: 'test.claims@1.0.0', instanceId: '', nameSpace: 'test', name: 'claims', version: '1.0.0', tier: 'trusted' },
      });
      const id = await start(definition('claims', [privileged('only')]), 'restricted', data);
      const instance = await runToEnd(persistence, id);

      expectRefused(instance, 'only', 'test_trust_privileged');
      expect(runs).toEqual([]);
    });

    it('comes from the build: instance data claiming restricted does not restrict a trusted run', async () => {
      const def = definition('claims-trusted', [
        privileged('only'),
        { id: 'read', type: 'set_variable', config: { action: 'set', key: 'secret', value: `\${env.${SERVER_SECRET_NAME}}` } },
      ]);
      const id = await start(def, 'trusted', freshData({ trustTier: 'restricted', tier: 'restricted' }));
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['only']);
      expect((instance.data as any).variables.secret).toBe(SERVER_SECRET_VALUE);
    });

    it('lets a module step registered as safe run in a restricted definition', async () => {
      const id = await start(definition('module-safe', [safe('a'), safe('b', { dependsOn: ['a'] })]), 'restricted');
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['a', 'b']);
    });
  });

  describe('a restricted definition of core safe steps', () => {
    it('runs to completion', async () => {
      const def = definition('safe-core', [
        { id: 'hello', type: 'log', config: { message: 'hello ${inputs.name}' } },
        { id: 'store', type: 'set_variable', dependsOn: ['hello'], config: { action: 'set', key: 'rows', value: '[1,2,3]' } },
        {
          id: 'shape',
          type: 'data_transformation',
          dependsOn: ['store'],
          config: {
            input: [{ n: 3 }, { n: 1 }, { n: 2 }],
            transformations: [{ type: 'sort', config: { field: 'n' } }],
            outputVariable: 'sorted',
          },
        },
        {
          id: 'check',
          type: 'validation',
          dependsOn: ['shape'],
          config: { rules: [{ field: '${inputs.name}', type: 'required' }] },
        },
        { id: 'todo', type: 'todo', dependsOn: ['check'], config: { action: 'create', listId: 'l', title: 'Do it' } },
        {
          id: 'fan',
          type: 'parallel',
          dependsOn: ['todo'],
          config: { branches: [{ name: 'a', steps: [{ id: 'pa', type: 'log', config: { message: 'a' } }] }, { name: 'b', steps: [{ id: 'pb', type: 'delay', config: { duration: 1 } }] }] },
        },
        { id: 'tx', type: 'saga', dependsOn: ['fan'], config: { steps: [{ id: 'inner', type: 'task', config: { name: 'inner' } }] } },
        { id: 'done', type: 'end', dependsOn: ['tx'], config: {} },
      ]);
      const id = await start(def, 'restricted', freshData({ inputs: { name: 'Ada' } }));
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      const data = instance.data as any;
      expect(data.stepResults.hello.outputs.message).toBe('hello Ada');
      expect(data.variables.sorted).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
      expect(data.stepResults.check.success).toBe(true);
      expect(data.stepResults.inner.success).toBe(true);
      expect(data.__errors).toBeUndefined();
    });
  });

  describe('environment templates', () => {
    const envDefinition = (name: string) =>
      definition(name, [
        { id: 'a', type: 'set_variable', config: { action: 'set', key: 'plain', value: `\${env.${SERVER_SECRET_NAME}}` } },
        { id: 'b', type: 'set_variable', dependsOn: ['a'], config: { action: 'set', key: 'process', value: `\${process.env.${SERVER_SECRET_NAME}}` } },
        { id: 'c', type: 'set_variable', dependsOn: ['b'], config: { action: 'set', key: 'spaced', value: `\${  env.${SERVER_SECRET_NAME}  }` } },
        { id: 'd', type: 'set_variable', dependsOn: ['c'], config: { action: 'set', key: 'chain', value: `\${inputs.none || process.env.${SERVER_SECRET_NAME} || 'none'}` } },
        { id: 'e', type: 'log', dependsOn: ['d'], config: { message: `value=\${env.${SERVER_SECRET_NAME}}`, data: { v: `\${process.env.${SERVER_SECRET_NAME}}` } } },
        {
          id: 'f',
          type: 'data_transformation',
          dependsOn: ['e'],
          config: { input: [{ v: `\${env.${SERVER_SECRET_NAME}}` }], transformations: [{ type: 'extract', config: { path: '0' } }], outputVariable: 'transformed' },
        },
        { id: 'g', type: 'set_variable', dependsOn: ['f'], config: { action: 'set', key: 'instance', value: '${env.INSTANCE_ONLY}' } },
      ]);

    it('never resolves process.env in a restricted run, through any template form', async () => {
      const id = await start(envDefinition('env-restricted'), 'restricted', freshData({ env: { INSTANCE_ONLY: 'from-instance' } }));
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      const data = instance.data as any;
      expect(JSON.stringify(data)).not.toContain(SERVER_SECRET_VALUE);
      expect(data.variables.chain).toBe('none');
      // The instance env still resolves.
      expect(data.variables.instance).toBe('from-instance');
    });

    it('resolves process.env in a trusted run, as before', async () => {
      const id = await start(envDefinition('env-trusted'), undefined, freshData({ env: { INSTANCE_ONLY: 'from-instance' } }));
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      const data = instance.data as any;
      expect(data.variables.plain).toBe(SERVER_SECRET_VALUE);
      expect(data.variables.process).toBe(SERVER_SECRET_VALUE);
      expect(data.variables.spaced).toBe(SERVER_SECRET_VALUE);
      expect(data.variables.chain).toBe(SERVER_SECRET_VALUE);
      expect(data.stepResults.e.outputs.message).toBe(`value=${SERVER_SECRET_VALUE}`);
      expect(data.variables.transformed).toEqual({ v: SERVER_SECRET_VALUE });
      expect(data.variables.instance).toBe('from-instance');
    });
  });
});
