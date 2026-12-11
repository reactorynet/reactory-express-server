/**
 * Step trust levels and workflow trust tiers.
 *
 * Every step type in the registry carries a trust level:
 *
 *   safe        the step works only on the run's own data (inputs, variables,
 *               step results, the instance `env`) and on nothing else. It cannot
 *               reach the file system, a shell, a database, the network, another
 *               workflow instance's data or arbitrary server code, and it does not
 *               evaluate code supplied by the author.
 *   privileged  everything else. This is the default: a step registered without
 *               a level, including every step contributed by a module, stays
 *               privileged until someone reviews it and registers it as safe.
 *
 * Every built workflow definition carries a tier:
 *
 *   trusted     module and catalog definitions, and definitions an administrator
 *               saved or promoted. All steps run, and templates behave as they
 *               always have. This is the default.
 *   restricted  definitions authored by ordinary users. Only safe steps run, and
 *               `${env.X}` / `${process.env.X}` read the instance `env` only.
 *
 * The tier is fixed when the engine class for a definition is built
 * (`buildYamlWorkflowClass`), never read from instance data.
 */

export type StepTrustLevel = 'safe' | 'privileged';

export type WorkflowTrustTier = 'trusted' | 'restricted';

export const STEP_TRUST_LEVELS: readonly StepTrustLevel[] = ['safe', 'privileged'];

export const WORKFLOW_TRUST_TIERS: readonly WorkflowTrustTier[] = ['trusted', 'restricted'];

/** Level of a step registered without one. */
export const DEFAULT_STEP_TRUST: StepTrustLevel = 'privileged';

/** Tier of a definition built without one. */
export const DEFAULT_WORKFLOW_TIER: WorkflowTrustTier = 'trusted';

/**
 * The level to record for a registration. Anything other than exactly `'safe'`
 * is privileged, so a typo or an unexpected value never opens a step.
 */
export function normaliseStepTrust(value: unknown): StepTrustLevel {
  return value === 'safe' ? 'safe' : 'privileged';
}

/**
 * The tier for a build. Omitted means trusted; an unknown value is a programming
 * error and throws rather than guessing in either direction.
 */
export function normaliseWorkflowTier(value: unknown): WorkflowTrustTier {
  if (value === undefined || value === null) return DEFAULT_WORKFLOW_TIER;
  if (value === 'trusted' || value === 'restricted') return value;
  throw new Error(
    `Unknown workflow trust tier "${String(value)}"; expected one of: ${WORKFLOW_TRUST_TIERS.join(', ')}`,
  );
}

/** Whether a step of the given level may run in a definition of the given tier. */
export function isStepAllowedInTier(tier: WorkflowTrustTier, trust: StepTrustLevel): boolean {
  return tier === 'trusted' || trust === 'safe';
}

/**
 * Whether template resolution may fall back to the server's `process.env`.
 * Only a trusted run may; an absent tier is the legacy, trusted behaviour, and
 * any other value is treated as restricted.
 */
export function mayReadServerEnvironment(tier: WorkflowTrustTier | undefined): boolean {
  return tier === undefined || tier === 'trusted';
}

/**
 * Why a step may not appear in a restricted definition. Shared by the run-time
 * guard and the save-time validator so both say the same thing.
 */
export function stepNotAllowedMessage(stepType: string, registered: boolean): string {
  return registered
    ? `the "${stepType}" step type is privileged and cannot run in a restricted workflow`
    : `the "${stepType}" step type is not registered, so it cannot run in a restricted workflow`;
}

/** What the guard needs from the step registry. */
export interface IStepTrustLookup {
  /** Level of a registered step type; privileged for a type that is not registered. */
  getStepTrust(stepType: string): StepTrustLevel;
}
