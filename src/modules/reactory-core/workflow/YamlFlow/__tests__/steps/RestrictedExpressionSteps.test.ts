/**
 * ConditionStep, WhileStep and ForEachStep run as ordinary steps outside the
 * engine graph (the standalone executor). In a restricted run each evaluates
 * its expression with the safe evaluator: `${...}` fragments are values, never
 * pasted into the expression, and a refused expression fails the step with its
 * message instead of reading as false. Trusted runs behave as before.
 */

import { ConditionStep } from '../../steps/core/ConditionStep';
import { WhileStep } from '../../steps/core/WhileStep';
import { ForEachStep } from '../../steps/core/ForEachStep';
import { MAX_FOREACH_ITEMS_ENV, MAX_WHILE_ITERATIONS_ENV } from '../../execution/ExpressionGuard';

const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() };

function context(tier: 'trusted' | 'restricted' | undefined, extra: Record<string, any> = {}): any {
  return {
    workflowInputs: { name: 'Ada', flag: 'on', rows: [1, 2, 3] },
    inputs: { name: 'Ada' },
    variables: { n: 5, list: ['a', 'b'] },
    env: { REGION: 'eu' },
    stepResults: { fetch: { success: true, outputs: { items: ['x', 'y'], count: 2 } } },
    workflow: { id: 'w', instanceId: 'i', nameSpace: 'test', name: 'flow', version: '1.0.0' },
    logger,
    trustTier: tier,
    ...extra,
  };
}

afterEach(() => {
  delete process.env[MAX_WHILE_ITERATIONS_ENV];
  delete process.env[MAX_FOREACH_ITEMS_ENV];
  delete (globalThis as any).__wp22Evaluated;
});

describe('ConditionStep', () => {
  const run = async (condition: any, tier: 'trusted' | 'restricted' | undefined, extra?: Record<string, any>) =>
    new ConditionStep('gate', { condition, thenSteps: ['t'], elseSteps: ['e'] }).execute(context(tier, extra));

  it.each([
    ['variables.n > 3', true],
    ["input.name.toLowerCase() === 'ada'", true],
    ['step.fetch.outputs.count === 2', true],
    ['${variables.n} > 3', true],
    ["${input.flag} === 'on' && ${variables.n} === 5", true],
    ['env.REGION === "eu"', true],
    ['variables.missing.deeper', false],
    // `inputs` and `steps` are not bound for a step, as with its trusted evaluator.
    ['inputs.name === "Ada"', false],
  ])('restricted: %s → %s', async (condition, expected) => {
    const result = await run(condition, 'restricted');
    expect(result.success).toBe(true);
    expect(result.outputs.conditionResult).toBe(expected);
    expect(result.outputs.selectedSteps).toEqual(expected ? ['t'] : ['e']);
  });

  it('restricted: a value can never change the meaning of the expression', async () => {
    const hostile = { workflowInputs: { name: "x' || (globalThis.__wp22Evaluated = true) || '" } };
    const result = await run("${input.name} === 'x'", 'restricted', hostile);
    expect(result.success).toBe(true);
    expect(result.outputs.conditionResult).toBe(false);
    expect((globalThis as any).__wp22Evaluated).toBeUndefined();
  });

  it.each(['variables.constructor', 'process.exit(1)', "require('fs')", '(globalThis.__wp22Evaluated = true)'])(
    'restricted: %s fails the step with its message, never a quiet false',
    async (condition) => {
      const result = await run(condition, 'restricted');
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/^Expression refused: /);
      expect((globalThis as any).__wp22Evaluated).toBeUndefined();
    },
  );

  it('trusted: unchanged, including text substitution of ${...} before new Function', async () => {
    // The template resolves to the bare word Ada, which new Function reads as an
    // undeclared name, so the condition is false. That is the trusted behaviour.
    expect((await run("${input.name} === 'Ada'", undefined)).outputs.conditionResult).toBe(false);
    expect((await run("${input.name} === 'Ada'", 'trusted')).outputs.conditionResult).toBe(false);
    expect((await run('variables.n > 3', 'trusted')).outputs.conditionResult).toBe(true);
    const refusedNowhere = await run('(globalThis.__wp22Evaluated = true)', 'trusted');
    expect(refusedNowhere.success).toBe(true);
    expect((globalThis as any).__wp22Evaluated).toBe(true);
  });
});

describe('WhileStep', () => {
  it('restricted: evaluates with the safe evaluator and reports the effective ceiling', async () => {
    process.env[MAX_WHILE_ITERATIONS_ENV] = '10';
    const result = await new WhileStep('spin', { condition: '${variables.n} < 10', maxIterations: 50, steps: [] }).execute(
      context('restricted'),
    );
    expect(result.success).toBe(true);
    expect(result.outputs).toMatchObject({ conditionResult: true, maxIterations: 10 });

    const lower = await new WhileStep('spin', { condition: 'false', maxIterations: 3 }).execute(context('restricted'));
    expect(lower.outputs.maxIterations).toBe(3);
  });

  it('restricted: a refused expression fails the step', async () => {
    const result = await new WhileStep('spin', { condition: 'this.x' }).execute(context('restricted'));
    expect(result.success).toBe(false);
    expect(result.error).toBe('Expression refused: `this` is not allowed');
  });

  it('trusted: unchanged', async () => {
    const result = await new WhileStep('spin', { condition: 'variables.n < 10', maxIterations: 50 }).execute(context(undefined));
    expect(result.outputs).toMatchObject({ conditionResult: true, maxIterations: 50 });
    expect((await new WhileStep('spin', { condition: 'false' }).execute(context('trusted'))).outputs.maxIterations).toBe(1000);
  });
});

describe('ForEachStep', () => {
  const run = (items: any, tier: 'trusted' | 'restricted' | undefined) =>
    new ForEachStep('each', { items, steps: [] }).execute(context(tier));

  it.each<[any, unknown[]]>([
    ['${steps.fetch.items}', ['x', 'y']],
    ['steps.fetch.items', ['x', 'y']],
    ['input.rows', [1, 2, 3]],
    ['variables.list', ['a', 'b']],
    ['stepResults.fetch.outputs.items', ['x', 'y']],
    [['p', 'q'], ['p', 'q']],
    ['variables.n', []],
    ['variables.missing.items', []],
  ])('restricted: %p → %p', async (items, expected) => {
    const result = await run(items, 'restricted');
    expect(result.success).toBe(true);
    expect(result.outputs.items).toEqual(expected);
  });

  it('restricted: a refused expression fails the step', async () => {
    const result = await run("require('fs').readdirSync('/')", 'restricted');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Expression refused: /);
  });

  it('restricted: more items than the ceiling fails the step', async () => {
    process.env[MAX_FOREACH_ITEMS_ENV] = '2';
    const result = await run('input.rows', 'restricted');
    expect(result.success).toBe(false);
    expect(result.error).toBe('for_each "each" has 3 items; the limit is 2');
  });

  it('trusted: unchanged (template text, then JSON)', async () => {
    expect((await run('${steps.fetch.items}', undefined)).outputs.items).toEqual(['x', 'y']);
    // Not a template: trusted ForEachStep does not evaluate bare expressions.
    expect((await run('steps.fetch.items', 'trusted')).outputs.items).toEqual([]);
    process.env[MAX_FOREACH_ITEMS_ENV] = '1';
    expect((await run('${input.rows}', 'trusted')).outputs.items).toEqual([1, 2, 3]);
  });
});
