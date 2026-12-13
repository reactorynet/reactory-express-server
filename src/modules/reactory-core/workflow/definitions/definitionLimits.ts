/**
 * Limits on the user-owned workflow definitions of people who are not
 * workflow administrators (WP-32).
 *
 * A client sets them in its setting `workflow.definitions.limits`, read through
 * `partner.getSetting` like `workflow.schedules.limits`. The setting is never
 * created when absent; a missing or malformed value means the default.
 *
 * | Field                    | Default | Meaning                                                                 |
 * | ------------------------ | ------- | ----------------------------------------------------------------------- |
 * | `maxDefinitionsPerUser`  | 20      | Workflows (not deleted) one user may own in the client                  |
 * | `maxVersionsPerWorkflow` | 10      | Versions (published or disabled, not deleted) kept per workflow         |
 * | `maxSourceBytes`         | 262144  | UTF-8 bytes of a draft's YAML and designer layout together (256 KiB)    |
 * | `maxSteps`               | 50      | Steps in a definition, nested steps included                            |
 *
 * The limits apply to the caller: a workflow administrator of the client
 * (ADMIN, WORKFLOW_ADMIN) or a holder of a platform role is not limited, also
 * when acting on someone else's definition.
 *
 * What each limit does:
 *
 * - `maxDefinitionsPerUser`: creating one more workflow is refused.
 * - `maxSourceBytes`: a create or a draft save over it is refused and stores
 *   nothing.
 * - `maxSteps`: a draft over it is stored with a problem, and publishing is
 *   refused while the problem remains, like any other problem.
 * - `maxVersionsPerWorkflow`: when publishing makes a workflow keep more
 *   versions than the limit, its oldest versions are deleted (soft delete)
 *   until it keeps exactly the limit. A deleted version is retired in the
 *   registry at once: it can no longer be seen or started, and a schedule
 *   pinned to it is disabled at its next firing by the existing firing check.
 *   Runs of it already in flight finish. Its version number is never reused.
 */

/** Name of the per-client setting. */
export const DEFINITION_LIMITS_SETTING_NAME = 'workflow.definitions.limits';

export interface IDefinitionLimits {
  maxDefinitionsPerUser: number;
  maxVersionsPerWorkflow: number;
  maxSourceBytes: number;
  maxSteps: number;
}

export const DEFAULT_DEFINITION_LIMITS: Readonly<IDefinitionLimits> = Object.freeze({
  maxDefinitionsPerUser: 20,
  maxVersionsPerWorkflow: 10,
  maxSourceBytes: 262_144,
  maxSteps: 50,
});

/** A whole number at least `minimum`, else the fallback. */
const wholeNumber = (value: unknown, minimum: number, fallback: number): number => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
  const whole = Math.floor(number);
  return whole >= minimum ? whole : fallback;
};

/** The limits a setting's data describes, each missing or malformed field replaced by its default. */
export function normaliseDefinitionLimits(data: unknown): IDefinitionLimits {
  const source = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return {
    maxDefinitionsPerUser: wholeNumber(source.maxDefinitionsPerUser, 0, DEFAULT_DEFINITION_LIMITS.maxDefinitionsPerUser),
    // At least one version is always kept: the one just published.
    maxVersionsPerWorkflow: wholeNumber(source.maxVersionsPerWorkflow, 1, DEFAULT_DEFINITION_LIMITS.maxVersionsPerWorkflow),
    maxSourceBytes: wholeNumber(source.maxSourceBytes, 1, DEFAULT_DEFINITION_LIMITS.maxSourceBytes),
    maxSteps: wholeNumber(source.maxSteps, 1, DEFAULT_DEFINITION_LIMITS.maxSteps),
  };
}

/** The client's limits, from `workflow.definitions.limits`. Never creates the setting. */
export function readClientDefinitionLimits(client: any): IDefinitionLimits {
  if (!client || typeof client.getSetting !== 'function') return { ...DEFAULT_DEFINITION_LIMITS };
  try {
    const setting = client.getSetting(DEFINITION_LIMITS_SETTING_NAME, null, false);
    return normaliseDefinitionLimits(setting?.data);
  } catch {
    return { ...DEFAULT_DEFINITION_LIMITS };
  }
}

/** UTF-8 size of a draft's source: its YAML and its designer layout. */
export function definitionSourceBytes(yaml: unknown, designer: unknown): number {
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return Buffer.byteLength(text(yaml), 'utf8') + Buffer.byteLength(text(designer), 'utf8');
}
