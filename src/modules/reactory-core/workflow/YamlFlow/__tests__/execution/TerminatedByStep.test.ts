/**
 * keepTerminatedByStep: what a step does before it throws the error of a guard
 * that has terminated the run. The engine suites (StepTrust, IdentityFailure,
 * SafeExpressions, SecretReferences) pin the outcome on a real host; these
 * pin the helper itself.
 */

import { keepTerminatedByStep } from '../../execution/TerminatedByStep';

const RUNNABLE = 0;
const TERMINATED = 3;
const DEAD_LETTERED = 4;

describe('keepTerminatedByStep', () => {
  it('puts the pointer below any retry budget when the step terminated the run', () => {
    const instance = { status: TERMINATED };
    const pointer = { retryCount: 0 };

    expect(keepTerminatedByStep(instance, pointer)).toBe(true);
    // The engine dead-letters at `retryCount >= maxRetries`, and the budget is 0.
    expect(pointer.retryCount).toBeLessThan(0);
    expect(instance.status).toBe(TERMINATED);
  });

  it.each([
    ['runnable', RUNNABLE],
    ['dead-lettered', DEAD_LETTERED],
  ])('leaves the pointer alone when the instance is %s', (_label, status) => {
    const instance = { status };
    const pointer = { retryCount: 2 };

    expect(keepTerminatedByStep(instance, pointer)).toBe(false);
    expect(pointer.retryCount).toBe(2);
  });

  it('says the run is terminated even when there is no pointer to adjust', () => {
    expect(keepTerminatedByStep({ status: TERMINATED }, undefined)).toBe(true);
    expect(keepTerminatedByStep({ status: TERMINATED }, null)).toBe(true);
  });

  it.each([[undefined], [null], ['3'], [3]])('is false for an instance that is not an object: %p', (instance) => {
    const pointer = { retryCount: 0 };

    expect(keepTerminatedByStep(instance, pointer)).toBe(false);
    expect(pointer.retryCount).toBe(0);
  });
});
