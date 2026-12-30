/**
 * Run-time trust check for YAML steps.
 *
 * YamlStepBody calls `refuseUntrustedStep` before it resolves an identity or
 * creates the step. The tier comes from the YamlStepBody itself, where
 * YamlFlowBuilder bound it when the definition's engine class was built; the
 * step's trust level comes from the step registry. Nothing is read from the
 * instance data, which a run could alter.
 *
 * A refusal terminates the run: the definition itself is not allowed in its
 * tier, so retrying or continuing past the step cannot help. It is recorded the
 * same way an unresolvable identity is (instance log, `data.__errors`, and a
 * termination reason with status Terminated), and the step never runs.
 */

import {
  TERMINATION_KEY,
  TerminationReasonCode,
  ensureMetaContainer,
  truncateReasonMessage,
} from '../../termination/TerminationReason';
import {
  IStepTrustLookup,
  WorkflowTrustTier,
  isStepAllowedInTier,
  normaliseWorkflowTier,
  stepNotAllowedMessage,
} from '../types/StepTrust';

/** workflow-es `WorkflowStatus.Terminated`. A literal so tests that mock the engine still work. */
const ENGINE_STATUS_TERMINATED = 3;

/** Thrown when a restricted definition reaches a step it may not run. */
export class StepTrustRefusedError extends Error {
  public readonly code = 'STEP_NOT_ALLOWED';

  constructor(
    message: string,
    public readonly stepId: string,
    public readonly stepType: string,
  ) {
    super(message);
    this.name = 'StepTrustRefusedError';
  }
}

/**
 * Record the refusal on the step and its engine instance, and return the error
 * the step body must throw. Returns null when the step may run.
 */
export function refuseUntrustedStep(args: {
  /** Tier bound by the builder; undefined means trusted (legacy, test harnesses). */
  tier: WorkflowTrustTier | undefined;
  step: { id: string; type?: unknown };
  registry: IStepTrustLookup & { hasStep?(stepType: string): boolean };
  /** The engine workflow instance (`StepExecutionContext.workflow`). */
  instance: any;
  /** The instance's YAML workflow data. */
  data: { __errors?: Array<{ stepId: string; message: string }> };
  logger: { error: (message: string, meta?: any) => void };
  now?: Date;
  /** The reason to give instead of the restricted tier's (WP-34: a shared run of a promoted definition). */
  reasonFor?: (stepType: string, registered: boolean) => string;
}): StepTrustRefusedError | null {
  const { step, registry, instance, data, logger } = args;
  // An unknown tier value fails closed: normaliseWorkflowTier throws, and so does
  // this check, before the step is created.
  const tier = normaliseWorkflowTier(args.tier);
  if (tier === 'trusted') return null;
  const stepType = String(step.type);
  if (isStepAllowedInTier(tier, registry.getStepTrust(stepType))) return null;

  const registered = typeof registry.hasStep === 'function' ? registry.hasStep(stepType) : true;
  const label = `Step "${step.id}" (${stepType})`;
  const reason = (args.reasonFor || stepNotAllowedMessage)(stepType, registered);
  const error = new StepTrustRefusedError(`${label} was refused: ${reason}`, step.id, stepType);
  const now = args.now || new Date();

  data.__errors = data.__errors || [];
  data.__errors.push({ stepId: step.id, message: error.message });
  logger.error(`${error.message}. The workflow run is terminated.`, {
    code: error.code,
    tier,
    stepType,
  });

  if (instance && typeof instance === 'object') {
    const meta = ensureMetaContainer(instance.data);
    if (meta) {
      meta[TERMINATION_KEY] = {
        // As for identity refusals: no dedicated code exists, and adding one
        // changes the GraphQL enum. The message carries the detail.
        code: TerminationReasonCode.CANCELLED,
        message: truncateReasonMessage(error.message),
        time: now.toISOString(),
        source: 'step',
      };
    }
    instance.status = ENGINE_STATUS_TERMINATED;
    if (!instance.completeTime) instance.completeTime = now;
  }

  return error;
}
