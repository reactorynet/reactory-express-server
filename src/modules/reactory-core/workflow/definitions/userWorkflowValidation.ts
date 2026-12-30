/**
 * The checks a stored, published user-owned definition passes before the
 * runner registers it (WP-31).
 *
 * A published version was validated when it was published, but the rules can
 * have changed since (a step made privileged, an expression form refused, a
 * new rule for secret references), and the document may have been written by
 * something other than the store. So the runner checks again on every load:
 *
 * 1. The document is what the store writes: a version in `user-<ownerId>`,
 *    with a valid name and version and a client key.
 * 2. The YAML parses and validates as a workflow definition, and names the
 *    same namespace, name and version as the document.
 * 3. The three save-time validators of the restricted tier pass: steps
 *    (`findStepTrustViolations`), expressions (`findUnsafeExpressions`) and
 *    secret references (`findSecretReferenceViolations`).
 * 4. The definition writes no `{ "$secret": "NAME" }` marker anywhere
 *    (`findLiteralSecretMarkers`): only the person starting a workflow hands a
 *    secret over, and a marker the author wrote never resolves for anyone the
 *    workflow is shared with.
 *
 * A version is checked as `restricted` unless the caller says it is
 * promoted (`options.tier`), which only the loader does, and only for a
 * version whose promotion record it verified (`promotion.ts`). Checked as
 * `trusted`, the findings a promotion lifts (`promotionChecks.ts`) are
 * dropped and every other check stays; a step type no module registers is
 * then reported as `STEP_TYPE_UNKNOWN`. Nothing in the document's YAML is read
 * to decide the tier.
 */
import { YamlFlowParser } from '../YamlFlow/YamlFlowParser';
import type { YamlWorkflowDefinition } from '../YamlFlow/types/WorkflowDefinition';
import { STEP_NOT_ALLOWED_CODE, findStepTrustViolations } from '../YamlFlow/validators/StepTrustValidator';
import {
  EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE,
  findUnsafeExpressions,
} from '../YamlFlow/validators/ExpressionSafetyValidator';
import {
  SECRET_REFERENCE_INVALID_CODE,
  findSecretReferenceViolations,
} from '../YamlFlow/validators/SecretReferenceValidator';
import {
  SECRET_MARKER_IN_DEFINITION_CODE,
  findLiteralSecretMarkers,
} from '../YamlFlow/validators/SharedRunSecretValidator';
import type { IStepTrustLookup } from '../YamlFlow/types/StepTrust';
import type { ISecretAcceptanceLookup } from '../YamlFlow/secrets/SecretReferences';
import type { WorkflowDefinitionRecord } from './WorkflowDefinitionStore';
import { isValidDefinitionVersion } from './versions';
import { USER_WORKFLOW_NAMESPACE_PREFIX } from './userWorkflowEntry';
import { PROMOTION_FINDING_CODES, remainingAfterPromotion } from './promotionChecks';

/** Codes of the problems this file reports, besides the validators' own. */
export const USER_WORKFLOW_PROBLEM_CODES = {
  NOT_A_STORE_DOCUMENT: 'USER_WORKFLOW_NOT_A_STORE_DOCUMENT',
  INVALID_DEFINITION: 'USER_WORKFLOW_INVALID_DEFINITION',
  IDENTITY_MISMATCH: 'USER_WORKFLOW_IDENTITY_MISMATCH',
  ID_TAKEN: 'USER_WORKFLOW_ID_TAKEN',
  BUILD_FAILED: 'USER_WORKFLOW_BUILD_FAILED',
  STEP_NOT_ALLOWED: STEP_NOT_ALLOWED_CODE,
  EXPRESSION_NOT_ALLOWED: EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE,
  SECRET_REFERENCE_INVALID: SECRET_REFERENCE_INVALID_CODE,
  SECRET_MARKER_IN_DEFINITION: SECRET_MARKER_IN_DEFINITION_CODE,
} as const;

/** One reason a definition was not registered. Carries no secret values. */
export interface IUserWorkflowProblem {
  code: string;
  message: string;
  /** Where in the definition, when the problem is in a step or expression. */
  path?: string;
  stepId?: string;
}

export type UserWorkflowValidation =
  | { ok: true; definition: YamlWorkflowDefinition }
  | { ok: false; problems: IUserWorkflowProblem[] };

export type UserWorkflowStepLookup = IStepTrustLookup & ISecretAcceptanceLookup & { hasStep?(stepType: string): boolean };

const OBJECT_ID = /^[0-9a-f]{24}$/;

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

/** Check 1: the document has the shape the store writes. */
const storeShapeProblems = (record: WorkflowDefinitionRecord): IUserWorkflowProblem[] => {
  const problems: IUserWorkflowProblem[] = [];
  const add = (message: string) => problems.push({ code: USER_WORKFLOW_PROBLEM_CODES.NOT_A_STORE_DOCUMENT, message });
  const ownerId = text(record.ownerId).toLowerCase();
  if (!OBJECT_ID.test(ownerId)) add(`The owner id '${text(record.ownerId)}' is not an ObjectId`);
  else if (record.nameSpace !== `${USER_WORKFLOW_NAMESPACE_PREFIX}${ownerId}`) {
    add(`The namespace '${text(record.nameSpace)}' is not the owner's namespace '${USER_WORKFLOW_NAMESPACE_PREFIX}${ownerId}'`);
  }
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(text(record.name))) add(`The name '${text(record.name)}' is not a valid workflow name`);
  if (!isValidDefinitionVersion(record.version)) add(`The version '${text(record.version)}' is not MAJOR.MINOR.PATCH`);
  if (!OBJECT_ID.test(text(record.clientId).toLowerCase())) add(`The client id '${text(record.clientId)}' is not an ObjectId`);
  if (text(record.clientKey).trim() === '') add('The client key is missing');
  return problems;
};

/**
 * Validate a stored version for registration as a restricted definition.
 * Returns the parsed definition when every check passes, otherwise every
 * problem found.
 */
export function validateUserWorkflowDefinition(
  record: WorkflowDefinitionRecord,
  steps: UserWorkflowStepLookup,
  options: { tier?: 'restricted' | 'trusted' } = {},
): UserWorkflowValidation {
  const trusted = options.tier === 'trusted';
  const shape = storeShapeProblems(record);
  if (shape.length > 0) return { ok: false, problems: shape };

  const parsed = new YamlFlowParser().parseFromString(text(record.yaml));
  if (!parsed.success || !parsed.workflow) {
    const errors = (parsed.errors || []).filter((error) => error.severity !== 'warning');
    return {
      ok: false,
      problems: (errors.length > 0 ? errors : [{ message: 'The YAML is not a valid workflow definition' }]).map((error: any) => ({
        code: USER_WORKFLOW_PROBLEM_CODES.INVALID_DEFINITION,
        message: String(error.message),
        ...(error.path ? { path: String(error.path) } : {}),
      })),
    };
  }
  const definition = parsed.workflow;

  const identity: IUserWorkflowProblem[] = [];
  for (const field of ['nameSpace', 'name', 'version'] as const) {
    if (text(definition[field]) !== text(record[field])) {
      identity.push({
        code: USER_WORKFLOW_PROBLEM_CODES.IDENTITY_MISMATCH,
        message: `The YAML's ${field} '${text(definition[field])}' differs from the stored '${text(record[field])}'`,
      });
    }
  }
  if (identity.length > 0) return { ok: false, problems: identity };

  const stepViolations = findStepTrustViolations(definition, 'restricted', steps);
  const unknownSteps: IUserWorkflowProblem[] = trusted
    ? stepViolations.filter((violation) => violation.reason === 'unregistered').map((violation) => ({
      code: PROMOTION_FINDING_CODES.STEP_TYPE_UNKNOWN,
      message: `Step "${violation.stepId}" has type "${violation.stepType}", which no module registers`,
      path: violation.path,
      stepId: violation.stepId,
    }))
    : [];
  const found: IUserWorkflowProblem[] = [
    ...unknownSteps,
    ...stepViolations.map((violation) => ({
      code: STEP_NOT_ALLOWED_CODE,
      message: violation.message,
      path: violation.path,
      stepId: violation.stepId,
    })),
    ...findUnsafeExpressions(definition).map((violation) => ({
      code: EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE,
      message: violation.message,
      path: violation.path,
      stepId: violation.stepId,
    })),
    ...findSecretReferenceViolations(definition, steps).map((violation) => ({
      code: SECRET_REFERENCE_INVALID_CODE,
      message: violation.message,
      path: violation.path,
      ...(violation.stepId ? { stepId: violation.stepId } : {}),
    })),
    ...findLiteralSecretMarkers(definition).map((finding) => ({
      code: SECRET_MARKER_IN_DEFINITION_CODE,
      message: finding.message,
      path: finding.path,
      ...(finding.stepId ? { stepId: finding.stepId } : {}),
    })),
  ];
  const problems = trusted ? remainingAfterPromotion(found) : found;
  return problems.length > 0 ? { ok: false, problems } : { ok: true, definition };
}
