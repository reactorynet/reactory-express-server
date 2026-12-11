/**
 * The delay step: in-process timer for short delays, the engine's durable sleep
 * for long ones, and no in-process timer longer than Node can hold.
 */

import {
  DEFAULT_DELAY_DURABLE_THRESHOLD_MS,
  DelayStep,
  ENV_DELAY_DURABLE_THRESHOLD_MS,
  MAX_IN_PROCESS_DELAY_MS,
  delayDurableThresholdMs,
} from '../../steps/core/DelayStep';
import { StepExecutionContext } from '../../steps/interfaces/IYamlStep';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';
import { YamlWorkflowExecutor } from '../../execution/YamlWorkflowExecutor';
import { ENV_RESTRICTED_MAX_DELAY_MS } from '../../policy/RestrictedLimits';

const DAY = 24 * 60 * 60 * 1000;

function makeContext(options: { suspend?: boolean; persistenceData?: any; tier?: 'trusted' | 'restricted' } = {}): StepExecutionContext {
  return {
    inputs: {},
    variables: {},
    env: {},
    stepResults: {},
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    workflow: { id: 'i-1', nameSpace: 'test', name: 'Delay', version: '1.0.0', instanceId: 'i-1' },
    ...(options.tier ? { trustTier: options.tier } : {}),
    ...(options.suspend === undefined
      ? {}
      : {
          control: {
            supportsSuspend: options.suspend,
            eventPublished: false,
            persistenceData: options.persistenceData,
          },
        }),
  } as any;
}

afterEach(() => {
  delete process.env[ENV_DELAY_DURABLE_THRESHOLD_MS];
  delete process.env[ENV_RESTRICTED_MAX_DELAY_MS];
});

describe('a delay at or below the durable threshold', () => {
  it('waits in-process even when the engine could suspend, keeping its timing', async () => {
    const started = Date.now();
    const result = await new DelayStep('wait', { duration: 200 }).execute(makeContext({ suspend: true }));

    expect(result.success).toBe(true);
    expect((result as any).control).toBeUndefined();
    expect(result.outputs.delayDuration).toBe(200);
    expect(result.outputs.actualDuration).toBeGreaterThanOrEqual(190);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('uses the default threshold of one minute', () => {
    expect(delayDurableThresholdMs()).toBe(DEFAULT_DELAY_DURABLE_THRESHOLD_MS);
    expect(DEFAULT_DELAY_DURABLE_THRESHOLD_MS).toBe(60_000);
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = 'soon';
    expect(delayDurableThresholdMs()).toBe(60_000);
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = '-1';
    expect(delayDurableThresholdMs()).toBe(60_000);
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = '0';
    expect(delayDurableThresholdMs()).toBe(0);
  });
});

describe('a delay above the durable threshold, on the engine', () => {
  it('returns a sleep directive with the wake-up time and its own resume state, without waiting', async () => {
    const before = Date.now();
    const result = await new DelayStep('wait', { durationText: '2h' }).execute(makeContext({ suspend: true }));
    const after = Date.now();

    expect(result.success).toBe(true);
    const control = (result as any).control;
    const wakeAt = new Date(control.sleep.until).getTime();
    expect(wakeAt).toBeGreaterThanOrEqual(before + 2 * 60 * 60 * 1000);
    expect(wakeAt).toBeLessThanOrEqual(after + 2 * 60 * 60 * 1000);
    expect(control.persist.__delay).toEqual({ stepId: 'wait', startedAt: expect.any(Number), wakeAt, duration: 7_200_000 });
    expect(result.outputs).toMatchObject({ delayDuration: 7_200_000, wakeAt: control.sleep.until });
    expect(after - before).toBeLessThan(500);
  });

  it('sleeps durably past the in-process timer limit', async () => {
    const result = await new DelayStep('wait', { durationText: '30d' }).execute(makeContext({ suspend: true }));
    expect(result.success).toBe(true);
    expect(result.outputs.delayDuration).toBe(30 * DAY);
    expect(result.outputs.delayDuration).toBeGreaterThan(MAX_IN_PROCESS_DELAY_MS);
  });

  it('follows the configured threshold', async () => {
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = '0';
    const result = await new DelayStep('wait', { duration: 5 }).execute(makeContext({ suspend: true }));
    expect((result as any).control.sleep).toBeDefined();
  });

  it('completes when woken at or after its wake-up time', async () => {
    const now = Date.now();
    const persistenceData = {
      __stepId: 'wait',
      __delay: { stepId: 'wait', startedAt: now - 7_200_500, wakeAt: now - 500, duration: 7_200_000 },
    };
    const result = await new DelayStep('wait', { durationText: '2h', message: 'done' }).execute(
      makeContext({ suspend: true, persistenceData }),
    );

    expect(result.success).toBe(true);
    expect((result as any).control).toBeUndefined();
    expect(result.outputs).toEqual({ delayDuration: 7_200_000, actualDuration: expect.any(Number), message: 'done' });
    expect(result.outputs.actualDuration).toBeGreaterThanOrEqual(7_200_500);
    expect(result.metadata).toMatchObject({ durable: true });
  });

  it('sleeps again until the same wake-up time when woken early', async () => {
    const now = Date.now();
    const state = { stepId: 'wait', startedAt: now - 1000, wakeAt: now + 60_000, duration: 61_000 };
    const result = await new DelayStep('wait', { duration: 61_000 }).execute(
      makeContext({ suspend: true, persistenceData: { __delay: state } }),
    );
    expect(new Date((result as any).control.sleep.until).getTime()).toBe(state.wakeAt);
    expect((result as any).control.persist.__delay).toEqual(state);
  });

  it("ignores another step's state and the engine's own retry bookkeeping", async () => {
    const now = Date.now();
    for (const persistenceData of [
      { __delay: { stepId: 'other', startedAt: now - 10, wakeAt: now - 5, duration: 5 } },
      { _errors: [{ message: 'earlier failure' }] },
      { __delay: { stepId: 'wait', startedAt: 'x', wakeAt: now, duration: 5 } },
    ]) {
      const result = await new DelayStep('wait', { durationText: '2h' }).execute(makeContext({ suspend: true, persistenceData }));
      expect((result as any).control.sleep).toBeDefined();
    }
  });

  it('does not apply the restricted maximum again when woken', async () => {
    process.env[ENV_RESTRICTED_MAX_DELAY_MS] = '1000';
    const now = Date.now();
    const persistenceData = { __delay: { stepId: 'wait', startedAt: now - 7_200_000, wakeAt: now, duration: 7_200_000 } };
    const result = await new DelayStep('wait', { durationText: '2h' }).execute(
      makeContext({ suspend: true, persistenceData, tier: 'restricted' }),
    );
    expect(result.success).toBe(true);
  });
});

describe('where the run cannot be suspended', () => {
  it.each([
    ['without a control channel', undefined],
    ['on an engine that reports it cannot suspend', false],
  ])('refuses a delay longer than the in-process timer limit, %s', async (_label, suspend) => {
    const started = Date.now();
    const result = await new DelayStep('wait', { durationText: '25d' }).execute(makeContext({ suspend }));

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      `Delay of ${25 * DAY}ms is longer than an in-process timer can wait (${MAX_IN_PROCESS_DELAY_MS}ms); it needs the durable workflow engine`,
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('waits in-process for a delay above the durable threshold', async () => {
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = '0';
    const result = await new DelayStep('wait', { duration: 30 }).execute(makeContext({ suspend: false }));
    expect(result.success).toBe(true);
    expect((result as any).control).toBeUndefined();
    expect(result.outputs.actualDuration).toBeGreaterThanOrEqual(25);
  });

  it('keeps the standalone executor working', async () => {
    process.env[ENV_DELAY_DURABLE_THRESHOLD_MS] = '0';
    const executor = new YamlWorkflowExecutor(new YamlStepRegistry());
    const result = await executor.executeWorkflow({
      nameSpace: 'test',
      name: 'standalone-delay',
      version: '1.0.0',
      steps: [{ id: 'wait', type: 'delay', config: { duration: 50 } }],
    } as any);
    expect(result.success).toBe(true);
    expect(result.executedSteps[0]).toMatchObject({ stepId: 'wait', success: true });
  });

  it('refuses a non-finite duration', async () => {
    const result = await new DelayStep('wait', { duration: Infinity }).execute(makeContext({ suspend: true }));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a finite number/);
  });
});
