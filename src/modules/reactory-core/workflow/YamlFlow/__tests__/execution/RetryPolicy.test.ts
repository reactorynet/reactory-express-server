/**
 * Retry contract for YAML steps on the durable engine.
 *
 * Pins the behaviour that BuildElectron@2.1.0 exposed as broken:
 *   - maxAttempts is the TOTAL number of attempts (1 = no retry). It used to be
 *     handed to the engine as "retries after the first", so maxAttempts: 1 ran twice;
 *   - a step without a policy inherits the workflow's metadata.retryPolicy. That
 *     was ignored, so the engine default (4 attempts, 60 s apart) applied;
 *   - after the final attempt the engine does NOT retry again;
 *   - backoffStrategy / initialDelay / maxDelay shape the delays;
 *   - retryOnErrors stops retries for errors that do not match;
 *   - a leaf inside a saga still triggers compensation;
 *   - the final error message says which attempt failed and why the run stopped.
 */

import {
  configureWorkflow,
  MemoryPersistenceProvider,
  WorkflowInstance,
} from '@reactorynet/workflow-es';
import { buildYamlWorkflowClass, engineWorkflowId } from '../../YamlFlowBuilder';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { BaseYamlStep } from '../../steps/base/BaseYamlStep';
import { configureYamlFlowRuntime } from '../../execution/YamlFlowRuntime';
import { StepExecutionContext, StepExecutionResult } from '../../steps/interfaces/IYamlStep';
import {
  computeRetryDelay,
  describeRetryPolicy,
  evaluateRetryFilter,
  isRetryableError,
  parseRetryPattern,
  resolveRetryPolicy,
  retryOnErrorsOf,
} from '../../execution/RetryPolicy';
import { createBoundedRegexTester, RegexBoundError } from '../../policy/BoundedRegex';

const COMPLETE = 2;
const TERMINATED = 3;
const DEAD_LETTERED = 4;

jest.setTimeout(60000);

/** Every run of every test step, in order. */
const runs: Array<{ step: string; at: number; attempt?: number }> = [];

/** Fails `failTimes` times with `message`, then succeeds. */
class FlakyStep extends BaseYamlStep {
  public readonly stepType = 'test_flaky';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const count = runs.filter((r) => r.step === this.id).length + 1;
    runs.push({ step: this.id, at: Date.now(), attempt: count });
    const failTimes = typeof this.config.failTimes === 'number' ? this.config.failTimes : Infinity;
    if (count <= failTimes) {
      return { success: false, error: this.config.message || 'transient failure', outputs: {}, metadata: {} };
    }
    context.variables[`${this.id}Done`] = count;
    return { success: true, outputs: { attempts: count }, metadata: {} };
  }
}

/** Throws instead of returning a failed result. */
class ThrowingStep extends BaseYamlStep {
  public readonly stepType = 'test_throwing';

  protected async executeStep(): Promise<StepExecutionResult> {
    runs.push({ step: this.id, at: Date.now() });
    throw new Error(this.config.message || 'boom');
  }
}

class MarkStep extends BaseYamlStep {
  public readonly stepType = 'test_mark';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    runs.push({ step: this.id, at: Date.now() });
    context.variables[this.config.key || this.id] = true;
    return { success: true, outputs: {}, metadata: {} };
  }
}

function registry(): YamlStepRegistry {
  const r = new YamlStepRegistry();
  r.registerStep('test_flaky', FlakyStep as any, {}, undefined, 'module');
  r.registerStep('test_throwing', ThrowingStep as any, {}, undefined, 'module');
  r.registerStep('test_mark', MarkStep as any, {}, undefined, 'module');
  return r;
}

const runsOf = (id: string) => runs.filter((r) => r.step === id);

describe('YAML step retry policy (durable engine)', () => {
  let persistence: MemoryPersistenceProvider;
  let host: any;

  beforeEach(() => {
    runs.length = 0;
    persistence = new MemoryPersistenceProvider();
    configureYamlFlowRuntime({ registry: registry(), systemContext: null });
  });

  afterEach(async () => {
    if (host) {
      await host.stop();
      host = null;
    }
  });

  async function run(def: any): Promise<WorkflowInstance> {
    // 1000 ms is the engine's minimum poll interval; a retry sleep resumes on a poll.
    const config = configureWorkflow({ pollIntervalMs: 1000 });
    config.usePersistence(persistence);
    config.allowSingleNodeProviders(true);
    host = config.getHost();
    host.registerWorkflow(buildYamlWorkflowClass(def));
    await host.start();
    const id = await host.startWorkflow(engineWorkflowId(def), def.version, {
      inputs: {}, variables: {}, stepResults: {}, env: {}, outputs: {},
    });
    const deadline = Date.now() + 45000;
    let instance: WorkflowInstance | undefined;
    while (Date.now() < deadline) {
      instance = await persistence.getWorkflowInstance(id);
      if (instance && [COMPLETE, TERMINATED, DEAD_LETTERED].includes(instance.status)) return instance;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`instance ${id} did not finish (status ${instance?.status})`);
  }

  const lastError = (instance: any): string => {
    const errors = (instance.executionPointers || [])
      .flatMap((p: any) => (p.persistenceData && p.persistenceData._errors) || []);
    return errors.length ? errors[errors.length - 1].message : '';
  };

  it('maxAttempts: 1 runs the step exactly once and dead-letters at once', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-once', version: '1.0.0',
      steps: [{ id: 'gate', type: 'test_flaky', retryPolicy: { maxAttempts: 1 }, config: { message: 'theme not found' } }],
    });
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(runsOf('gate')).toHaveLength(1);
    expect(lastError(instance)).toMatch(/theme not found \(no retries configured\)/);
  });

  it('maxAttempts: 3 runs a permanently failing step 3 times, not 4', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-three', version: '1.0.0',
      steps: [{
        id: 'flaky', type: 'test_flaky',
        retryPolicy: { maxAttempts: 3, backoffStrategy: 'fixed', initialDelay: 100 },
        config: { message: 'upstream 503' },
      }],
    });
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(runsOf('flaky')).toHaveLength(3);
    expect(lastError(instance)).toMatch(/upstream 503 \(all 3 attempts failed\)/);
  });

  it('recovers when a later attempt succeeds and continues the workflow', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-recover', version: '1.0.0',
      steps: [
        { id: 'flaky', type: 'test_flaky', retryPolicy: { maxAttempts: 3, backoffStrategy: 'fixed', initialDelay: 100 }, config: { failTimes: 2 } },
        { id: 'after', type: 'test_mark', dependsOn: 'flaky', config: {} },
      ],
    });
    expect(instance.status).toBe(COMPLETE);
    expect(runsOf('flaky')).toHaveLength(3);
    expect(instance.data.variables.flakyDone).toBe(3);
    expect(instance.data.variables.after).toBe(true);
  });

  it('a step without a policy inherits the workflow metadata.retryPolicy', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-inherit', version: '1.0.0',
      metadata: { retryPolicy: { maxAttempts: 1, backoffStrategy: 'linear', initialDelay: 2000 } },
      steps: [{ id: 'inherits', type: 'test_flaky', config: {} }],
    });
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(runsOf('inherits')).toHaveLength(1);
  });

  it('a step policy overrides the workflow policy field by field', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-override', version: '1.0.0',
      metadata: { retryPolicy: { maxAttempts: 1, backoffStrategy: 'fixed', initialDelay: 100 } },
      steps: [{ id: 'own', type: 'test_flaky', retryPolicy: { maxAttempts: 2 }, config: {} }],
    });
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(runsOf('own')).toHaveLength(2);
  });

  it('retryOnErrors: a non-matching error is not retried', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-filter', version: '1.0.0',
      steps: [{
        id: 'filtered', type: 'test_flaky',
        retryPolicy: { maxAttempts: 5, backoffStrategy: 'fixed', initialDelay: 100, retryOnErrors: ['ECONNRESET', '/\\b50[23]\\b/'] },
        config: { message: 'invalid input: theme missing' },
      }],
    });
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(runsOf('filtered')).toHaveLength(1);
    expect(lastError(instance)).toMatch(/matches none of retryOnErrors/);
  });

  it('retries a thrown error under the same policy as a failed result', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-throw', version: '1.0.0',
      steps: [{ id: 'thrower', type: 'test_throwing', retryPolicy: { maxAttempts: 2, backoffStrategy: 'fixed', initialDelay: 100 }, config: { message: 'socket hang up' } }],
    });
    expect(instance.status).toBe(DEAD_LETTERED);
    expect(runsOf('thrower')).toHaveLength(2);
    expect(lastError(instance)).toMatch(/socket hang up \(all 2 attempts failed\)/);
  });

  it('continueOnError still skips retries and carries on', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-continue', version: '1.0.0',
      steps: [
        { id: 'soft', type: 'test_flaky', continueOnError: true, retryPolicy: { maxAttempts: 3 }, config: {} },
        { id: 'after', type: 'test_mark', dependsOn: 'soft', config: {} },
      ],
    });
    expect(instance.status).toBe(COMPLETE);
    expect(runsOf('soft')).toHaveLength(1);
    expect(instance.data.variables.after).toBe(true);
  });

  it('a final failure inside a saga still runs the compensation', async () => {
    const instance = await run({
      nameSpace: 'test', name: 'retry-saga', version: '1.0.0',
      steps: [{
        id: 'tx', type: 'saga',
        config: {
          steps: [{ id: 'work', type: 'test_flaky', retryPolicy: { maxAttempts: 2, backoffStrategy: 'fixed', initialDelay: 100 }, config: {} }],
          compensate: [{ id: 'undo', type: 'test_mark', config: { key: 'compensated' } }],
        },
      }],
    });
    expect(runsOf('work')).toHaveLength(2);
    expect(instance.data.variables.compensated).toBe(true);
  });

  it('waits the backoff delay between attempts', async () => {
    await run({
      nameSpace: 'test', name: 'retry-timing', version: '1.0.0',
      steps: [{ id: 'slow', type: 'test_flaky', retryPolicy: { maxAttempts: 2, backoffStrategy: 'fixed', initialDelay: 1500 }, config: {} }],
    });
    const [first, second] = runsOf('slow');
    expect(second.at - first.at).toBeGreaterThanOrEqual(1500);
  });
});

describe('RetryPolicy resolution', () => {
  it('defaults to 3 attempts, exponential from 1000ms, capped at 30000ms', () => {
    const p = resolveRetryPolicy(undefined, undefined);
    expect(p).toMatchObject({ maxAttempts: 3, backoffStrategy: 'exponential', initialDelay: 1000, maxDelay: 30000, source: 'default' });
  });

  it('merges step over workflow field by field and records the source', () => {
    const p = resolveRetryPolicy({ maxAttempts: 5 }, { maxAttempts: 1, backoffStrategy: 'linear', initialDelay: 2000 });
    expect(p).toMatchObject({ maxAttempts: 5, backoffStrategy: 'linear', initialDelay: 2000, source: 'step' });
    expect(resolveRetryPolicy(undefined, { maxAttempts: 1 }).source).toBe('workflow');
  });

  it('accepts a JSON-string policy (GraphQL JSON scalar) and clamps bad values', () => {
    expect(resolveRetryPolicy('{"maxAttempts":2}').maxAttempts).toBe(2);
    expect(resolveRetryPolicy({ maxAttempts: 0 }).maxAttempts).toBe(1);
    expect(resolveRetryPolicy({ maxAttempts: 99 }).maxAttempts).toBe(10);
    expect(resolveRetryPolicy({ backoffStrategy: 'quantum' }).backoffStrategy).toBe('exponential');
    expect(resolveRetryPolicy('not json').maxAttempts).toBe(3);
  });

  it('computes fixed, linear and exponential delays with the maxDelay cap', () => {
    const fixed = resolveRetryPolicy({ backoffStrategy: 'fixed', initialDelay: 2000 });
    const linear = resolveRetryPolicy({ backoffStrategy: 'linear', initialDelay: 2000 });
    const exp = resolveRetryPolicy({ backoffStrategy: 'exponential', initialDelay: 2000, maxDelay: 10000 });
    expect([1, 2, 3].map((n) => computeRetryDelay(fixed, n))).toEqual([2000, 2000, 2000]);
    expect([1, 2, 3].map((n) => computeRetryDelay(linear, n))).toEqual([2000, 4000, 6000]);
    expect([1, 2, 3, 4].map((n) => computeRetryDelay(exp, n))).toEqual([2000, 4000, 8000, 10000]);
  });

  it('matches retryOnErrors by case-insensitive substring or /regex/', () => {
    const p = resolveRetryPolicy({ retryOnErrors: ['econnreset', '/^HTTP 5\\d\\d/'] });
    expect(isRetryableError(p, 'read ECONNRESET')).toBe(true);
    expect(isRetryableError(p, 'HTTP 503 upstream')).toBe(true);
    expect(isRetryableError(p, 'HTTP 404')).toBe(false);
    expect(isRetryableError(resolveRetryPolicy({}), 'anything')).toBe(true);
  });

  it('tests /regex/ entries through a bounded tester when one is given (restricted definitions)', () => {
    const p = resolveRetryPolicy({ retryOnErrors: ['econnreset', '/^HTTP 5\\d\\d/'] });
    const tester = createBoundedRegexTester();
    expect(isRetryableError(p, 'read ECONNRESET', tester)).toBe(true);
    expect(isRetryableError(p, 'HTTP 503 upstream', tester)).toBe(true);
    expect(isRetryableError(p, 'HTTP 404', tester)).toBe(false);
    // An invalid pattern is matched literally, with or without the tester.
    const invalid = resolveRetryPolicy({ retryOnErrors: ['/(unclosed/'] });
    expect(isRetryableError(invalid, 'saw /(unclosed/ here')).toBe(true);
    expect(isRetryableError(invalid, 'saw /(unclosed/ here', tester)).toBe(true);
    expect(isRetryableError(invalid, 'something else', tester)).toBe(false);
  });

  it('answers "do not retry", with the reason, when a bound is reached', () => {
    const slow = resolveRetryPolicy({ retryOnErrors: ['/^(a+)+$/'] });
    const message = `${'a'.repeat(32)}!`;
    const tester = createBoundedRegexTester({ timeoutMs: 20, budgetMs: 100 });
    expect(() => isRetryableError(slow, message, tester)).toThrow(RegexBoundError);
    const answer = evaluateRetryFilter(slow, message, createBoundedRegexTester({ timeoutMs: 20, budgetMs: 100 }));
    expect(answer.retryable).toBe(false);
    expect(answer.unevaluated).toMatch(/did not finish within 20ms and was stopped/);
    // The reason names the pattern's limits, never the failure message.
    expect(answer.unevaluated).not.toContain(message);

    const long = resolveRetryPolicy({ retryOnErrors: [`/${'x'.repeat(1001)}/`] });
    expect(evaluateRetryFilter(long, 'x', createBoundedRegexTester()).unevaluated).toMatch(/at most 1000/);
    // Without a tester (trusted definitions) the same policy is evaluated natively.
    expect(evaluateRetryFilter(long, 'x'.repeat(1001))).toEqual({ retryable: true });
    expect(evaluateRetryFilter(resolveRetryPolicy({ retryOnErrors: ['/x/'] }), 'y')).toEqual({ retryable: false });
  });

  it('splits a /regex/ entry and reads the entries of a policy value', () => {
    expect(parseRetryPattern('/^a$/gi')).toEqual({ source: '^a$', flags: 'gi' });
    expect(parseRetryPattern('timeout')).toBeNull();
    expect(retryOnErrorsOf({ retryOnErrors: ['a', '', 3, '/b/'] })).toEqual(['a', '/b/']);
    expect(retryOnErrorsOf('{"retryOnErrors":["c"]}')).toEqual(['c']);
    expect(retryOnErrorsOf(undefined)).toEqual([]);
  });

  it('describes a policy for the instance log', () => {
    expect(describeRetryPolicy(resolveRetryPolicy({ maxAttempts: 1 }))).toBe('1 attempt (no retry)');
    expect(describeRetryPolicy(resolveRetryPolicy({ maxAttempts: 3, backoffStrategy: 'fixed', initialDelay: 500 })))
      .toBe('3 attempts, 500ms apart');
  });
});
