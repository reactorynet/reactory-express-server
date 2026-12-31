/**
 * Run-time trust check for YAML steps.
 *
 * YamlStepBody calls `decideStepTrust` before it resolves an identity or
 * creates the step, and acts on the decision: on a refusal it calls
 * `recordStepTrustRefusal` and throws. The tier and, for a user-owned
 * definition, its owner come from the YamlStepBody itself, where
 * YamlFlowBuilder bound them when the definition's engine class was built; the
 * step's trust level comes from the step registry. The tier is never read
 * from instance data. Whether a run of a promoted definition is its owner's
 * is read from the run's identity, the identity the step acts as, with the
 * owner the builder bound (`RunAuthority.effectiveRunAuthority`).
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
import { sharedRunOfPromotedMessage, stepGuardTier } from './PromotedSharedRunGuard';
import type { IDefinitionOwner } from './RunAuthority';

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
 * What the step body does with a step before it runs (WP-20, WP-34, WP-37):
 *
 * - `run`: the step may run;
 * - `refuse`: the step may not run here; the caller records the refusal
 *   (`recordStepTrustRefusal`), which terminates the run, and throws;
 * - `approval`: a privileged step of a promoted user-owned version in a run
 *   that is not its owner's (decision D12). The step runs only under an
 *   approval the server recorded for this execution; until one exists the
 *   run waits, and a rejected or expired request ends it
 *   (`StepApprovalGate.ts`). Nothing of the step is created, no context is
 *   built and no secret is resolved before then.
 *
 * Decided by `decideStepTrust`, the one place that answers it.
 */
export type StepTrustDecision =
  | { outcome: 'run' }
  | {
    outcome: 'approval';
    stepType: string;
    /** The tier the step was checked against (`restricted` in a shared run). */
    tier: WorkflowTrustTier;
  }
  | {
    outcome: 'refuse';
    stepType: string;
    /** The tier the step was checked against. */
    tier: WorkflowTrustTier;
    /** Why, for the run's record. */
    reason: string;
    /** True when the definition is a promoted user-owned one and the run is not its owner's. */
    sharedRunOfPromoted: boolean;
  };

/**
 * Whether a step may run. Pure: it records nothing.
 *
 * The tier is the one the builder bound into the step. A restricted
 * definition may run only steps registered `safe`. A user-owned definition
 * built trusted (a promoted version) is checked the same way in a run by
 * anyone but its owner, that is a shared run as the builder-bound owner and
 * the run's authority say (`PromotedSharedRunGuard.ts`), except that a
 * registered privileged step there needs an approval (`approval`) rather
 * than being refused. Every other step of a trusted definition runs.
 */
export function decideStepTrust(args: {
  /** Tier bound by the builder; undefined means trusted (legacy, test harnesses). */
  tier: WorkflowTrustTier | undefined;
  /** Owner bound by the builder into a user-owned definition's steps; null for platform definitions. */
  definitionOwner?: IDefinitionOwner | null;
  /** The instance's YAML workflow data, for the run's identity and authority. */
  data?: { __identity?: { userId?: unknown } | null } | null;
  step: { id: string; type?: unknown };
  registry: IStepTrustLookup & { hasStep?(stepType: string): boolean };
}): StepTrustDecision {
  const { step, registry } = args;
  const guard = stepGuardTier(args.tier, args.definitionOwner ?? null, args.data ?? null);
  // An unknown tier value fails closed: normaliseWorkflowTier throws, and so does
  // this check, before the step is created.
  const tier = normaliseWorkflowTier(guard.tier);
  if (tier === 'trusted') return { outcome: 'run' };
  const stepType = String(step.type);
  if (isStepAllowedInTier(tier, registry.getStepTrust(stepType))) return { outcome: 'run' };

  const registered = typeof registry.hasStep === 'function' ? registry.hasStep(stepType) : true;
  // A registered privileged step of a promoted version, in a run that is not
  // its owner's, waits for an approval instead of ending the run (WP-37). A
  // restricted definition's privileged step, and a step type that is not
  // registered, are still refused.
  if (guard.sharedRunOfPromoted && registered) return { outcome: 'approval', stepType, tier };
  const reason = guard.sharedRunOfPromoted
    ? sharedRunOfPromotedMessage(stepType, registered)
    : stepNotAllowedMessage(stepType, registered);
  return { outcome: 'refuse', stepType, tier, reason, sharedRunOfPromoted: guard.sharedRunOfPromoted };
}

/**
 * Record a refusal on the step and its engine instance (instance log,
 * `data.__errors`, a termination reason, status Terminated), and return the
 * error the step body must throw. The caller also calls `keepTerminatedByStep`
 * before the throw, so the engine does not dead-letter the run.
 */
export function recordStepTrustRefusal(args: {
  decision: Extract<StepTrustDecision, { outcome: 'refuse' }>;
  step: { id: string; type?: unknown };
  /** The engine workflow instance (`StepExecutionContext.workflow`). */
  instance: any;
  /** The instance's YAML workflow data. */
  data: { __errors?: Array<{ stepId: string; message: string }> };
  logger: { error: (message: string, meta?: any) => void };
  now?: Date;
}): StepTrustRefusedError {
  const { decision, step, instance, data, logger } = args;
  const { stepType, tier } = decision;
  const label = `Step "${step.id}" (${stepType})`;
  const error = new StepTrustRefusedError(`${label} was refused: ${decision.reason}`, step.id, stepType);
  const now = args.now || new Date();

  data.__errors = data.__errors || [];
  data.__errors.push({ stepId: step.id, message: error.message });
  logger.error(`${error.message}. The workflow run is terminated.`, {
    code: error.code,
    tier,
    stepType,
    ...(decision.sharedRunOfPromoted ? { sharedRunOfPromoted: true } : {}),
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
