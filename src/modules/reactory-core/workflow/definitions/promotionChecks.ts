/**
 * Which findings a promotion lifts (WP-34, decision D2).
 *
 * A user-owned definition is checked as a restricted definition. Some
 * findings exist only because of that tier: a step registered privileged, or
 * an expression the safe evaluator refuses (a trusted definition evaluates
 * expressions as platform definitions do). A workflow administrator who
 * promotes reviewed content lifts exactly those. Every other finding stays,
 * for a promoted version as for any other: the definition must still parse
 * and validate, keep within the author limits of `workflow.definitions.limits`,
 * declare and use secrets correctly, carry no secret marker, no
 * `startFromSharedRuns` mark and no promotion field, and so on.
 *
 * This is the one place the codes are classified. A code in neither list is
 * never lifted (`isLiftedByPromotion` answers false), and the test beside
 * this file fails when a finding code appears in the checks without being
 * classified here.
 *
 * The restricted tier's run-time limits (the server environment kept out of
 * templates, the outbound address policy, the `service_invoke` allowlist,
 * bounded regular expressions and loops, the delay ceiling) are bound into
 * the built definition by its tier and report no finding at check time; a
 * promoted version is built trusted, so they do not apply to it. The rules
 * for shared runs (decision D10) do not depend on the tier and apply to a
 * promoted version unchanged.
 */
import { STEP_NOT_ALLOWED_CODE } from '../YamlFlow/validators/StepTrustValidator';
import { EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE } from '../YamlFlow/validators/ExpressionSafetyValidator';
import { SECRET_REFERENCE_INVALID_CODE } from '../YamlFlow/validators/SecretReferenceValidator';
import {
  SECRET_MARKER_IN_DEFINITION_CODE,
  SECRET_REFERENCE_OWNER_ONLY_CODE,
} from '../YamlFlow/validators/SharedRunSecretValidator';
import { WAIT_EVENT_TIMEOUT_CODE } from '../YamlFlow/validators/WaitEventTimeoutContract';
import { RETRY_PATTERN_TOO_LONG_CODE } from '../YamlFlow/validators/RetryPatternValidator';
import { USER_WORKFLOWS_NOT_ENABLED_CODE } from './userWorkflowsSwitch';
import { USER_NAMESPACE_RESERVED_CODE } from './reservedUserNamespace';
import {
  INVOKE_TARGET_OWNER_ONLY_CODE,
  SHARED_RUN_START_MARK_IN_DEFINITION_CODE,
  SHARED_RUN_START_MARK_NOT_SETTABLE_CODE,
} from '../YamlFlow/policy/SharedRunStartPolicy';

/** Codes this package adds. */
export const PROMOTION_FINDING_CODES = Object.freeze({
  /** A promotion field (`promotion`, `trustTier`, ...) written in a definition. */
  PROMOTION_FIELD_IN_DEFINITION: 'PROMOTION_FIELD_IN_DEFINITION',
  /** A step type no module registers. Reported for a definition checked as trusted. */
  STEP_TYPE_UNKNOWN: 'STEP_TYPE_UNKNOWN',
  /** The source is larger than the client's author limit. */
  SOURCE_TOO_LARGE: 'USER_WORKFLOW_SOURCE_TOO_LARGE',
});

/** Findings that exist only because a user-owned definition is restricted. A promotion lifts them. */
export const LIFTED_BY_PROMOTION: readonly string[] = Object.freeze([
  STEP_NOT_ALLOWED_CODE,
  EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE,
]);

/** Findings a promotion never lifts. Listed so that every code is classified on purpose. */
export const NEVER_LIFTED_BY_PROMOTION: readonly string[] = Object.freeze([
  // The document and its shape (userWorkflowValidation.ts).
  'USER_WORKFLOW_NOT_A_STORE_DOCUMENT',
  'USER_WORKFLOW_INVALID_DEFINITION',
  'USER_WORKFLOW_IDENTITY_MISMATCH',
  'USER_WORKFLOW_ID_TAKEN',
  'USER_WORKFLOW_BUILD_FAILED',
  // Secrets: not tier rules (WP-12, WP-35).
  SECRET_REFERENCE_INVALID_CODE,
  SECRET_MARKER_IN_DEFINITION_CODE,
  SECRET_REFERENCE_OWNER_ONLY_CODE,
  // Shared runs (WP-35).
  SHARED_RUN_START_MARK_IN_DEFINITION_CODE,
  SHARED_RUN_START_MARK_NOT_SETTABLE_CODE,
  INVOKE_TARGET_OWNER_ONLY_CODE,
  // Draft checks and author limits (draftChecks.ts, definitionLimits.ts).
  'YAML_PARSE_ERROR',
  'NOT_A_WORKFLOW',
  'USER_WORKFLOW_TOO_MANY_STEPS',
  PROMOTION_FINDING_CODES.SOURCE_TOO_LARGE,
  // A bound on retry patterns (WP-36): a limit on what an author may write, kept after promotion.
  RETRY_PATTERN_TOO_LONG_CODE,
  // Refusals before any check (WP-62): the client's switch is off, or a
  // platform save path named a user namespace.
  USER_WORKFLOWS_NOT_ENABLED_CODE,
  USER_NAMESPACE_RESERVED_CODE,
  // This package.
  PROMOTION_FINDING_CODES.PROMOTION_FIELD_IN_DEFINITION,
  PROMOTION_FINDING_CODES.STEP_TYPE_UNKNOWN,
  // The parser and schema validator (YamlFlowParser.ts, validators/YamlValidator.ts).
  WAIT_EVENT_TIMEOUT_CODE,
  'CIRCULAR_DEPENDENCY',
  'DUPLICATE_STEP_ID',
  'FILE_READ_ERROR',
  'INVALID_CONDITIONAL_EXPRESSION',
  'INVALID_DEPENDENCY',
  'INVALID_OUTPUT_SOURCE',
  'INVALID_STEP_TIMEOUT',
  'INVALID_TIMEOUT',
  'INVALID_VERSION_FORMAT',
  'ISOLATED_STEP',
  'NAMESPACE_CONVENTION',
  'PARSER_ERROR',
  'PARSE_ERROR',
  'SCHEMA_VALIDATION_ERROR',
  'SUBSTITUTION_VALIDATION_ERROR',
  'UNUSED_REQUIRED_INPUT',
  'YAML_PARSE_WARNING',
  // The draft check's code for a parser warning that has none.
  'WARNING',
]);

/** Whether a promotion lifts a finding. Unclassified codes are never lifted. */
export function isLiftedByPromotion(code: unknown): boolean {
  return typeof code === 'string' && LIFTED_BY_PROMOTION.includes(code);
}

/** The findings that remain for a definition checked as trusted. */
export function remainingAfterPromotion<T extends { code?: unknown }>(findings: T[]): T[] {
  return findings.filter((finding) => !isLiftedByPromotion(finding.code));
}

/**
 * Fields only the promotion path writes, on the stored document. None of them
 * is read from a definition's YAML, and a user-owned definition may not name
 * any of them: on create and draft save they are refused at the top level, in
 * `metadata` and in `metadata.security` (where a platform definition keeps its
 * security settings), and a draft that holds one cannot be published or
 * promoted.
 */
export const PROMOTION_DEFINITION_FIELDS: readonly string[] = Object.freeze([
  'promotion', 'trustTier', 'tier', 'promotedBy', 'promotedAt',
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/** Where a parsed definition names a promotion field, e.g. `metadata.trustTier`. */
export function promotionFieldPaths(definition: unknown): string[] {
  if (!isPlainObject(definition)) return [];
  const paths: string[] = [];
  const scan = (holder: unknown, prefix: string) => {
    if (!isPlainObject(holder)) return;
    for (const field of PROMOTION_DEFINITION_FIELDS) {
      if (hasOwn(holder, field)) paths.push(`${prefix}${field}`);
    }
  };
  scan(definition, '');
  const metadata = definition.metadata;
  scan(metadata, 'metadata.');
  if (isPlainObject(metadata)) scan(metadata.security, 'metadata.security.');
  return paths;
}
