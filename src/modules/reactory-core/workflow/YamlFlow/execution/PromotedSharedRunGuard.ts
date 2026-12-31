/**
 * Privileged steps of a promoted user-owned version run freely only in its
 * owner's own runs (WP-34, with decision D10); in anyone else's run each one
 * needs an approval (WP-37, decision D12).
 *
 * A workflow administrator may promote a user-owned version to the trusted
 * tier, so its privileged steps run. Several privileged steps act through the
 * run's Reactory context, that is as the person the run acts as (`graphql*`,
 * `user_lookup`, `user_activity`, `email`, `search`, ...). In a shared run,
 * a run started by someone other than the definition's owner (or started by
 * one), that person is the starter, and decision D10 says such a run acts
 * with no more authority than the owner has. So in a shared run of a
 * user-owned definition the run-time step guard checks steps as it would in
 * a restricted definition: safe steps run, a privileged step does not run on the
 * starter's authority: the run waits until a person who may approve answers
 * (`StepApprovalGate.ts`), and the approved step runs as that person. An
 * unregistered step type is refused and the run is terminated, as any
 * refused step is. The owner's own runs, and schedules the owner keeps, use
 * the promoted tier.
 *
 * Read from what the builder bound into the step (the tier and the owner)
 * and the run's authority (`RunAuthority.ts`), which treats a run as shared
 * whenever its identity is not the owner, whatever its data says.
 */
import type { WorkflowTrustTier } from '../types/StepTrust';
import { normaliseWorkflowTier, stepNotAllowedMessage } from '../types/StepTrust';
import { effectiveRunAuthority, type IDefinitionOwner } from './RunAuthority';

/**
 * The tier the run-time step guard checks a step against: the built tier,
 * except `restricted` for a trusted user-owned definition in a shared run.
 */
export function stepGuardTier(
  tier: WorkflowTrustTier | undefined,
  definitionOwner: IDefinitionOwner | null | undefined,
  data: { __identity?: { userId?: unknown } | null } | null | undefined,
): { tier: WorkflowTrustTier | undefined; sharedRunOfPromoted: boolean } {
  if (normaliseWorkflowTier(tier) !== 'trusted' || !definitionOwner) return { tier, sharedRunOfPromoted: false };
  const authority = effectiveRunAuthority(data, definitionOwner, data?.__identity?.userId);
  return authority.shared ? { tier: 'restricted', sharedRunOfPromoted: true } : { tier, sharedRunOfPromoted: false };
}

/** The refusal reason for a step in a shared run of a promoted definition. */
export function sharedRunOfPromotedMessage(stepType: string, registered = true): string {
  if (!registered) return stepNotAllowedMessage(stepType, false);
  return `the "${stepType}" step type is privileged; in a promoted workflow it runs only in runs of the workflow's owner, `
    + 'not in a run started by someone it is shared with';
}
