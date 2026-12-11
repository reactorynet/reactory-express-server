/**
 * Safe expressions on a real workflow-es host.
 *
 * A restricted definition may branch and loop: condition, for_each and while
 * are interpreted by the builder with the safe evaluator instead of
 * `new Function`. These tests build definitions restricted, run them on an
 * in-memory engine and pin that:
 *
 *   1. nested conditions inside loops run to completion and take the branches
 *      their expressions select, including `${...}` fragments;
 *   2. a refused expression fails closed when reached: the run terminates with
 *      a recorded reason, nothing in the step runs, nothing is evaluated, and it
 *      is not retried; this holds for refusals found while evaluating, from the
 *      data, too;
 *   3. `while` iterations and `for_each` items are bounded, by the server
 *      ceilings (environment variables) and a smaller `maxIterations`;
 *   4. expressions read the instance env, never the server's process.env.
 */

const mockContextFactory = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

/** Instance log lines, captured from the per-instance log manager. */
const mockInstanceLog: Array<{ instanceId: string; level: string; message: string }> = [];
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
    private write(level: string, message: string) {
      mockInstanceLog.push({ instanceId: this.instanceId, level, message });
    }
    debug(message: string) { this.write('debug', message); }
    info(message: string) { this.write('info', message); }
    warn(message: string) { this.write('warn', message); }
    error(message: string) { this.write('error', message); }
    async close() {
      registry.delete(this.instanceId);
    }
  }
  return { __esModule: true, InstanceResourceManager };
});

import { configureWorkflow, MemoryPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { clearWorkflowContextCache, configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import { WorkflowTrustTier } from '../../types/StepTrust';
import { MAX_FOREACH_ITEMS_ENV, MAX_WHILE_ITERATIONS_ENV } from '../../execution/ExpressionGuard';
import { findUnsafeExpressions } from '../../validators/ExpressionSafetyValidator';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;
/** workflow-es PointerStatus.Failed */
const POINTER_FAILED = 6;

jest.setTimeout(30000);

const SYSTEM_CONTEXT: any = { id: 'system-context', user: null, partner: null };
const SERVER_SECRET_NAME = 'WP22_ENGINE_SERVER_SECRET';

/** Every execution of a probe step, as `<id>:<variables.count>`. */
const runs: string[] = [];

/**
 * Records its run. `config.increment` adds one to `variables.count` (or to the
 * variable it names); `config.reset` sets the variable it names to 0.
 */
class CounterProbe extends BaseYamlStep {
  public readonly stepType = 'test_expr_probe';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    if (this.config.reset) context.variables[this.config.reset] = 0;
    if (this.config.increment) {
      const name = typeof this.config.increment === 'string' ? this.config.increment : 'count';
      context.variables[name] = (context.variables[name] || 0) + 1;
    }
    runs.push(`${this.id}:${context.variables.count ?? '-'}`);
    return { success: true, outputs: { count: context.variables.count, flag: this.config.flag }, metadata: {} };
  }
}

function registry(): YamlStepRegistry {
  const r = new YamlStepRegistry();
  r.registerStep('test_expr_probe', CounterProbe as any, { trust: 'safe' }, undefined, 'module');
  return r;
}

const probe = (id: string, config: Record<string, any> = {}, extra: Record<string, any> = {}) => ({
  id,
  type: 'test_expr_probe',
  config,
  ...extra,
});

function definition(name: string, steps: any[]) {
  return { nameSpace: 'test', name, version: '1.0.0', steps };
}

function freshData(extra: Record<string, any> = {}) {
  return { inputs: {}, variables: {}, stepResults: {}, env: {}, outputs: {}, ...extra };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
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

describe('safe expressions on the engine', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;

  beforeEach(() => {
    runs.length = 0;
    mockInstanceLog.length = 0;
    delete (globalThis as any).__wp22Evaluated;
    process.env[SERVER_SECRET_NAME] = 'server-only';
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
    delete process.env[MAX_WHILE_ITERATIONS_ENV];
    delete process.env[MAX_FOREACH_ITEMS_ENV];
    delete (globalThis as any).__wp22Evaluated;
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

  /** The run was terminated by `stepId` with exactly this message, once. */
  function expectFailedClosed(instance: WorkflowInstance, stepId: string, stepType: string, detail: string) {
    expect(instance.status).toBe(TERMINATED);
    const data = instance.data as any;
    const message = `Step "${stepId}" (${stepType}) failed: ${detail}`;
    expect(data.__reactory.termination).toMatchObject({ code: 'cancelled', source: 'step', message });
    expect(instance.completeTime).toBeTruthy();
    expect(data.__errors).toEqual([{ stepId, message }]);
    expect(instance.executionPointers.filter((p: any) => p.status === POINTER_FAILED)).toHaveLength(1);
    const errors = mockInstanceLog.filter((line) => line.level === 'error');
    expect(errors.map((line) => line.message)).toEqual([`${message}. The workflow run is terminated.`]);
  }

  describe('a restricted definition that branches and loops', () => {
    // while count < 4: increment, then branch on even/odd, with a nested
    // condition in each branch. Then a for_each over three items whose body
    // holds a condition with a nested condition.
    const branching = () =>
      definition('branching', [
        probe('begin'),
        {
          id: 'loop',
          type: 'while',
          dependsOn: ['begin'],
          config: {
            condition: 'variables.count === undefined || variables.count < 4',
            steps: [
              probe('bump', { increment: true }),
              {
                id: 'parity',
                type: 'condition',
                dependsOn: ['bump'],
                config: {
                  condition: 'variables.count % 2 === 0',
                  thenSteps: [
                    probe('even'),
                    {
                      id: 'big',
                      type: 'condition',
                      dependsOn: ['even'],
                      // A ${...} fragment inside a larger expression.
                      config: { condition: '${variables.count} > 2', thenSteps: [probe('evenBig')], elseSteps: [probe('evenSmall')] },
                    },
                  ],
                  elseSteps: [
                    probe('odd'),
                    {
                      id: 'first',
                      type: 'condition',
                      dependsOn: ['odd'],
                      config: { condition: 'variables.count === 1 && input.mode.toLowerCase() === "full"', thenSteps: [probe('oddFirst')] },
                    },
                  ],
                },
              },
            ],
          },
        },
        {
          id: 'each',
          type: 'for_each',
          dependsOn: ['loop'],
          config: {
            items: 'input.items',
            itemVariable: 'item',
            steps: [
              {
                id: 'outer',
                type: 'condition',
                config: {
                  condition: "input.items.length === 3 && ['full', 'FULL'].includes(input.mode)",
                  thenSteps: [
                    {
                      id: 'inner',
                      type: 'condition',
                      config: { condition: '!(steps.begin.count > 0)', thenSteps: [probe('nested')] },
                    },
                  ],
                },
              },
            ],
          },
        },
        probe('finish', {}, { dependsOn: ['each'] }),
      ]);

    it('runs to completion and takes the branches its expressions select', async () => {
      const def = branching();
      expect(findUnsafeExpressions(def)).toEqual([]);
      const id = await start(def, 'restricted', freshData({ inputs: { mode: 'FULL', items: ['a', 'b', 'c'] } }));
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      const data = instance.data as any;
      expect(data.__errors).toBeUndefined();
      expect(data.__reactory?.termination).toBeUndefined();
      expect(runs).toEqual([
        'begin:-',
        'bump:1', 'odd:1', 'oddFirst:1',
        'bump:2', 'even:2', 'evenSmall:2',
        'bump:3', 'odd:3',
        'bump:4', 'even:4', 'evenBig:4',
        'nested:4', 'nested:4', 'nested:4',
        'finish:4',
      ]);
      // A finished loop leaves no counter behind.
      expect(data.__reactory?.whileIterations ?? {}).toEqual({});
    });

    it('takes the same branches as the same definition built trusted, apart from the fragment', async () => {
      // Trusted, `${variables.count} > 2` cannot be parsed by new Function and is
      // always false; everything else matches.
      const id = await start(branching(), 'trusted', freshData({ inputs: { mode: 'FULL', items: ['a', 'b', 'c'] } }));
      const instance = await runToEnd(persistence, id);

      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual([
        'begin:-',
        'bump:1', 'odd:1', 'oddFirst:1',
        'bump:2', 'even:2', 'evenSmall:2',
        'bump:3', 'odd:3',
        'bump:4', 'even:4', 'evenSmall:4',
        'nested:4', 'nested:4', 'nested:4',
        'finish:4',
      ]);
    });

    it('treats a missing path as undefined, not as a failure', async () => {
      const def = definition('missing', [
        {
          id: 'gate',
          type: 'condition',
          config: { condition: 'input.not.there === 1', thenSteps: [probe('then')], elseSteps: [probe('else')] },
        },
        { id: 'each', type: 'for_each', dependsOn: ['gate'], config: { items: 'input.none.items', steps: [probe('body')] } },
        { id: 'spin', type: 'while', dependsOn: ['each'], config: { condition: 'steps.nothing.done', steps: [probe('w')] } },
      ]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['else:-']);
    });
  });

  describe('a refused expression fails closed at run time', () => {
    const refusedConditions: Array<[string, string, string]> = [
      ['constructor', 'variables.constructor', 'Expression refused: the property name "constructor" is not allowed'],
      ['__proto__', "variables['__proto__'] === undefined", 'Expression refused: the property name "__proto__" is not allowed'],
      ['a constructor chain', "''.constructor.constructor('return process')", 'Expression refused: the property name "constructor" is not allowed'],
      ['process', 'process.env.WP22_ENGINE_SERVER_SECRET', 'Expression refused: the name "process" is not available; expressions may use input, inputs, variables, env, steps, step, stepResults, workflow'],
      ['require', "require('child_process')", 'Expression refused: only these calls are allowed: Number(), String(), Boolean(), string includes, startsWith, endsWith, indexOf, toLowerCase, toUpperCase, trim and array includes, indexOf'],
      ['a call through a computed property', "input.name['toUpperCase']()", 'Expression refused: calls through a computed property (`a[b]()`) are not allowed'],
      ['a fragment with a global', '${globalThis.__wp22Evaluated = true} || true', 'Expression refused: assignment is not allowed'],
    ];

    it.each(refusedConditions)('in a condition: %s', async (_label, condition, detail) => {
      const def = definition('refused-condition', [
        probe('before'),
        {
          id: 'gate',
          type: 'condition',
          dependsOn: ['before'],
          retryPolicy: { maxAttempts: 5, initialDelay: 1 },
          config: { condition, thenSteps: [probe('then')], elseSteps: [probe('else')] },
        },
        probe('after', {}, { dependsOn: ['gate'] }),
      ]);
      // The save-time check finds it first.
      expect(findUnsafeExpressions(def).map((v) => [v.stepId, v.message])).toEqual([
        ['gate', `Step "gate" (condition) at steps[gate].config.condition: ${detail}`],
      ]);

      const id = await start(def, 'restricted', freshData({ inputs: { name: 'Ada' } }));
      const instance = await runToEnd(persistence, id);

      expectFailedClosed(instance, 'gate', 'condition', detail);
      expect(runs).toEqual(['before:-']);
      expect((globalThis as any).__wp22Evaluated).toBeUndefined();
      expect(JSON.stringify(instance.data)).not.toContain('server-only');

      // Not retried: give a due retry every chance to happen.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      const after = await persistence.getWorkflowInstance(id);
      expect(after.status).toBe(TERMINATED);
      expect((after.data as any).__errors).toHaveLength(1);
      expect(runs).toEqual(['before:-']);
    });

    it('in a while condition and in for_each items, nested in a container', async () => {
      for (const [type, config] of [
        ['while', { condition: 'variables.constructor', steps: [probe('body')] }],
        ['for_each', { items: "require('fs')", steps: [probe('body')] }],
      ] as Array<[string, any]>) {
        runs.length = 0;
        mockInstanceLog.length = 0;
        const def = definition(`refused-${type}`, [
          { id: 'tx', type: 'saga', config: { steps: [probe('before'), { id: 'gate', type, dependsOn: ['before'], config }] } },
        ]);
        expect(findUnsafeExpressions(def).map((v) => v.path)).toEqual([
          `steps[tx].config.steps[gate].config.${type === 'while' ? 'condition' : 'items'}`,
        ]);
        const id = await start(def, 'restricted');
        const instance = await runToEnd(persistence, id);
        expect(instance.status).toBe(TERMINATED);
        expect((instance.data as any).__reactory.termination.message).toMatch(
          new RegExp(`^Step "gate" \\(${type}\\) failed: Expression refused: `),
        );
        expect(runs).toEqual(['before:-']);
        await host.stop();
        host = null;
      }
    });

    it('when the data makes a computed property name forbidden', async () => {
      const def = definition('refused-from-data', [
        { id: 'gate', type: 'condition', config: { condition: 'variables[input.key] === undefined', thenSteps: [probe('then')] } },
      ]);
      // Nothing to find before the data exists.
      expect(findUnsafeExpressions(def)).toEqual([]);
      const id = await start(def, 'restricted', freshData({ inputs: { key: '__proto__' } }));
      const instance = await runToEnd(persistence, id);

      expectFailedClosed(instance, 'gate', 'condition', 'Expression refused: the property name "__proto__" is not allowed');
      expect(runs).toEqual([]);
    });

    it('builds trusted definitions with the same expression as before (new Function)', async () => {
      const def = definition('trusted-global', [
        { id: 'gate', type: 'condition', config: { condition: '${(globalThis.__wp22Evaluated = true)}', thenSteps: [probe('then')] } },
      ]);
      const id = await start(def, undefined);
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(COMPLETE);
      expect((globalThis as any).__wp22Evaluated).toBe(true);
      expect(runs).toEqual(['then:-']);
    });
  });

  describe('loop ceilings', () => {
    const endless = (extra: Record<string, any> = {}) =>
      definition('endless', [
        { id: 'spin', type: 'while', config: { condition: 'true', steps: [probe('tick', { increment: true })], ...extra } },
        probe('after', {}, { dependsOn: ['spin'] }),
      ]);

    it('ends a while loop that passes the server ceiling', async () => {
      process.env[MAX_WHILE_ITERATIONS_ENV] = '3';
      const id = await start(endless(), 'restricted');
      const instance = await runToEnd(persistence, id);

      expectFailedClosed(instance, 'spin', 'while', 'while "spin" passed its limit of 3 iterations');
      expect(runs).toEqual(['tick:1', 'tick:2', 'tick:3']);
    });

    it("uses the step's maxIterations when it is lower", async () => {
      process.env[MAX_WHILE_ITERATIONS_ENV] = '50';
      const id = await start(endless({ maxIterations: 2 }), 'restricted');
      const instance = await runToEnd(persistence, id);

      expectFailedClosed(instance, 'spin', 'while', 'while "spin" passed its limit of 2 iterations');
      expect(runs).toEqual(['tick:1', 'tick:2']);
    });

    it('ignores a maxIterations above the server ceiling', async () => {
      process.env[MAX_WHILE_ITERATIONS_ENV] = '2';
      const id = await start(endless({ maxIterations: 100 }), 'restricted');
      const instance = await runToEnd(persistence, id);
      expectFailedClosed(instance, 'spin', 'while', 'while "spin" passed its limit of 2 iterations');
    });

    it('lets a loop run exactly up to its ceiling', async () => {
      process.env[MAX_WHILE_ITERATIONS_ENV] = '3';
      const def = definition('bounded', [
        { id: 'spin', type: 'while', config: { condition: '!(variables.count >= 3)', steps: [probe('tick', { increment: true })] } },
        probe('after', {}, { dependsOn: ['spin'] }),
      ]);
      const id = await start(def, 'restricted');
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['tick:1', 'tick:2', 'tick:3', 'after:3']);
    });

    it('counts each run of a nested while from zero', async () => {
      process.env[MAX_WHILE_ITERATIONS_ENV] = '2';
      // The outer loop runs twice and each inner loop twice: four inner iterations
      // in all, but no single loop passes the ceiling of 2.
      const def = definition('nested-loops', [
        {
          id: 'outer',
          type: 'while',
          config: {
            condition: 'variables.rounds === undefined || variables.rounds < 2',
            steps: [
              probe('round', { increment: 'rounds', reset: 'count' }),
              {
                id: 'inner',
                type: 'while',
                dependsOn: ['round'],
                config: { condition: 'variables.count < 2', steps: [probe('tick', { increment: true })] },
              },
            ],
          },
        },
      ]);
      const instance = await runToEnd(persistence, await start(def, 'restricted'));
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['round:0', 'tick:1', 'tick:2', 'round:0', 'tick:1', 'tick:2']);
      expect((instance.data as any).__reactory?.whileIterations ?? {}).toEqual({});
    });

    it('ends a for_each with more items than the server ceiling, before any item runs', async () => {
      process.env[MAX_FOREACH_ITEMS_ENV] = '3';
      const def = definition('many', [
        { id: 'each', type: 'for_each', config: { items: 'input.rows', steps: [probe('body')] } },
      ]);
      const id = await start(def, 'restricted', freshData({ inputs: { rows: [1, 2, 3, 4] } }));
      const instance = await runToEnd(persistence, id);

      expectFailedClosed(instance, 'each', 'for_each', 'for_each "each" has 4 items; the limit is 3');
      expect(runs).toEqual([]);
    });

    it('bounds an inline items list too, and allows one at the ceiling', async () => {
      process.env[MAX_FOREACH_ITEMS_ENV] = '2';
      const over = definition('inline-over', [{ id: 'each', type: 'for_each', config: { items: [1, 2, 3], steps: [probe('body')] } }]);
      let instance = await runToEnd(persistence, await start(over, 'restricted'));
      expectFailedClosed(instance, 'each', 'for_each', 'for_each "each" has 3 items; the limit is 2');
      await host.stop();
      host = null;

      runs.length = 0;
      mockInstanceLog.length = 0;
      const at = definition('inline-at', [{ id: 'each', type: 'for_each', config: { items: [1, 2], steps: [probe('body')] } }]);
      instance = await runToEnd(persistence, await start(at, 'restricted'));
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['body:-', 'body:-']);
    });

    it('does not bound a trusted run', async () => {
      process.env[MAX_FOREACH_ITEMS_ENV] = '1';
      process.env[MAX_WHILE_ITERATIONS_ENV] = '1';
      const def = definition('trusted-loops', [
        { id: 'each', type: 'for_each', config: { items: [1, 2, 3], steps: [probe('body')] } },
        { id: 'spin', type: 'while', dependsOn: ['each'], config: { condition: 'variables.count === undefined || variables.count < 3', steps: [probe('tick', { increment: true })] } },
      ]);
      const instance = await runToEnd(persistence, await start(def, undefined));
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['body:-', 'body:-', 'body:-', 'tick:1', 'tick:2', 'tick:3']);
    });
  });

  describe('environment', () => {
    it('expressions read the instance env and never the server process.env', async () => {
      const def = definition('env', [
        {
          id: 'gate',
          type: 'condition',
          config: {
            condition: `env.${SERVER_SECRET_NAME} === undefined && env.REGION === 'eu'`,
            thenSteps: [probe('instanceOnly')],
            elseSteps: [probe('leaked')],
          },
        },
      ]);
      const id = await start(def, 'restricted', freshData({ env: { REGION: 'eu' } }));
      const instance = await runToEnd(persistence, id);
      expect(instance.status).toBe(COMPLETE);
      expect(runs).toEqual(['instanceOnly:-']);
    });
  });
});
