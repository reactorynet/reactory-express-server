/**
 * A step that ends its own run.
 *
 * Three guards end a run from inside a step: a privileged step in a restricted
 * definition (StepTrustGuard), an identity that cannot be used
 * (WorkflowIdentity) and a refused expression or a passed loop ceiling
 * (ExpressionGuard). Each one sets the instance to Terminated, records the
 * reason on it, and returns an error for the step to throw, so that the engine
 * marks the pointer Failed.
 *
 * The engine acts on that throw with the definition's retry budget.
 * YamlFlowBuilder sets the budget to 0, so that an ordinary final failure
 * dead-letters the instance at once (see RetryPolicy.ts). Dead-lettering would
 * also replace the Terminated status, and the runner would then record a
 * dead-letter reason over the one the guard wrote.
 *
 * The engine dead-letters a pointer only when its retry count has reached the
 * budget. Below it, the engine marks the pointer Failed, counts the attempt and
 * leaves the instance status alone. The instance is Terminated, not Runnable,
 * so nothing picks the pointer up again. That is what these guards relied on
 * before the budget was 0.
 *
 * So the caller of a guard puts the pointer one below any budget before it
 * throws. The engine's own count brings it back to 0. The error entry the
 * engine writes for this attempt carries the count as it was when the step
 * threw, which is -1.
 */

/** workflow-es `WorkflowStatus.Terminated`. A literal so tests that mock the engine still work. */
const ENGINE_STATUS_TERMINATED = 3;

/**
 * Call after a guard has run and before throwing what it returned.
 *
 * Returns true when the step has terminated the run, in which case the engine
 * will not dead-letter the throw. Returns false, and changes nothing, when the
 * instance is not Terminated: the throw is then an ordinary failure.
 */
export function keepTerminatedByStep(
  /** The engine workflow instance (`StepExecutionContext.workflow`). */
  instance: any,
  /** The engine execution pointer (`StepExecutionContext.pointer`). */
  pointer: any,
): boolean {
  if (!instance || typeof instance !== 'object' || instance.status !== ENGINE_STATUS_TERMINATED) return false;
  if (pointer && typeof pointer === 'object') pointer.retryCount = -1;
  return true;
}
