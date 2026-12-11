/**
 * Run-time handling of expressions in restricted definitions.
 *
 * In a restricted build, YamlFlowBuilder evaluates `condition`, `while` and
 * `for_each` expressions with the safe evaluator (expressions/SafeExpression.ts)
 * and bounds both loops. When an expression is refused, or a loop passes its
 * ceiling, the run is terminated the same way the step trust guard terminates
 * it: an instance log line, an entry in `data.__errors`, a termination reason
 * and status Terminated. The structural step fails, nothing in it runs, and it
 * is not retried.
 */

import {
  TERMINATION_KEY,
  TerminationReasonCode,
  ensureMetaContainer,
  truncateReasonMessage,
} from '../../termination/TerminationReason';
import { SafeExpressionError } from '../expressions/SafeExpression';

/** workflow-es `WorkflowStatus.Terminated`. A literal so tests that mock the engine still work. */
const ENGINE_STATUS_TERMINATED = 3;

export const LOOP_LIMIT_EXCEEDED_CODE = 'LOOP_LIMIT_EXCEEDED';

/** Default most iterations of one `while` loop in a restricted run. */
export const DEFAULT_RESTRICTED_MAX_WHILE_ITERATIONS = 1000;

/** Default most items one `for_each` may iterate over in a restricted run. */
export const DEFAULT_RESTRICTED_MAX_FOREACH_ITEMS = 1000;

export const MAX_WHILE_ITERATIONS_ENV = 'REACTORY_WORKFLOW_RESTRICTED_MAX_WHILE_ITERATIONS';
export const MAX_FOREACH_ITEMS_ENV = 'REACTORY_WORKFLOW_RESTRICTED_MAX_FOREACH_ITEMS';

/** Thrown when a restricted run's loop passes its ceiling. */
export class LoopLimitError extends Error {
  public readonly code = LOOP_LIMIT_EXCEEDED_CODE;

  constructor(message: string) {
    super(message);
    this.name = 'LoopLimitError';
  }
}

/** A positive integer from the environment, or the default when unset or invalid. */
function positiveIntegerFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** The loop ceilings for restricted runs, read from the environment each time. */
export function restrictedLoopLimits(): { maxWhileIterations: number; maxForEachItems: number } {
  return {
    maxWhileIterations: positiveIntegerFromEnv(MAX_WHILE_ITERATIONS_ENV, DEFAULT_RESTRICTED_MAX_WHILE_ITERATIONS),
    maxForEachItems: positiveIntegerFromEnv(MAX_FOREACH_ITEMS_ENV, DEFAULT_RESTRICTED_MAX_FOREACH_ITEMS),
  };
}

/**
 * The iteration ceiling of one restricted `while` step: the server ceiling, or
 * the step's own `maxIterations` when that is a smaller positive integer.
 */
export function restrictedWhileCeiling(maxIterations: unknown): number {
  const ceiling = restrictedLoopLimits().maxWhileIterations;
  return typeof maxIterations === 'number' && Number.isInteger(maxIterations) && maxIterations > 0
    ? Math.min(maxIterations, ceiling)
    : ceiling;
}

/** Where restricted runs count the iterations of each active `while` loop. */
const WHILE_COUNTERS_KEY = 'whileIterations';

/**
 * Count the start of one iteration of the `while` loop whose engine pointer is
 * `loopKey`; throws LoopLimitError when that would pass `ceiling`. Call with
 * `continuing: false` when the loop ends, to drop its counter.
 */
export function countWhileIteration(
  data: any,
  loopKey: string,
  continuing: boolean,
  ceiling: number,
  label: string,
): void {
  const meta = ensureMetaContainer(data);
  if (!meta) return;
  const counters: Record<string, number> = meta[WHILE_COUNTERS_KEY] || (meta[WHILE_COUNTERS_KEY] = {});
  if (!continuing) {
    delete counters[loopKey];
    return;
  }
  const next = (counters[loopKey] || 0) + 1;
  if (next > ceiling) {
    delete counters[loopKey];
    throw new LoopLimitError(`${label} passed its limit of ${ceiling} iterations`);
  }
  counters[loopKey] = next;
}

/** Throws LoopLimitError when a restricted `for_each` has more items than allowed. */
export function assertForEachWithinLimit(items: unknown[], label: string): void {
  const ceiling = restrictedLoopLimits().maxForEachItems;
  if (items.length > ceiling) {
    throw new LoopLimitError(`${label} has ${items.length} items; the limit is ${ceiling}`);
  }
}

/**
 * Record a refused expression or a passed loop ceiling on the run, terminate
 * it, and return the error the structural step must throw. Any other error is
 * returned unchanged, to fail the step as it would have.
 */
export function failRunForExpression(args: {
  step: { id: string; type?: unknown };
  error: unknown;
  /** The engine workflow instance (`StepExecutionContext.workflow`). */
  instance: any;
  /** The instance's YAML workflow data. */
  data: { __errors?: Array<{ stepId: string; message: string }> };
  logger?: { error: (message: string, meta?: any) => void } | null;
  now?: Date;
}): Error {
  const { step, error, instance, data, logger } = args;
  if (!(error instanceof SafeExpressionError) && !(error instanceof LoopLimitError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const now = args.now || new Date();
  const message = `Step "${step.id}" (${String(step.type)}) failed: ${error.message}`;
  const failure = error instanceof SafeExpressionError
    ? Object.assign(new SafeExpressionError(error.reason, error.detail), { message })
    : new LoopLimitError(message);

  data.__errors = data.__errors || [];
  data.__errors.push({ stepId: step.id, message });
  try {
    logger?.error(`${message}. The workflow run is terminated.`, { code: failure.code, stepType: step.type });
  } catch {
    /* logging must not change the outcome */
  }

  if (instance && typeof instance === 'object') {
    const meta = ensureMetaContainer(instance.data);
    if (meta) {
      meta[TERMINATION_KEY] = {
        // As for step trust refusals: no dedicated code exists, and adding one
        // changes the GraphQL enum. The message carries the detail.
        code: TerminationReasonCode.CANCELLED,
        message: truncateReasonMessage(message),
        time: now.toISOString(),
        source: 'step',
      };
    }
    instance.status = ENGINE_STATUS_TERMINATED;
    if (!instance.completeTime) instance.completeTime = now;
  }
  return failure;
}
