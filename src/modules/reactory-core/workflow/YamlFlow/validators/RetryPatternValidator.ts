/**
 * Save and publish check for restricted definitions: a `retryOnErrors` entry
 * written as `/pattern/flags` must fit the pattern length a restricted run
 * allows (`RESTRICTED_REGEX_MAX_PATTERN_LENGTH`, policy/RestrictedLimits.ts).
 *
 * At run time such a pattern is tested under the bounds of
 * policy/BoundedRegex.ts, and one over the length limit can never be
 * evaluated, so the failure it filters is never retried. Reporting it when the
 * draft is saved tells the author before a run does.
 *
 * Reads the step's own `retryPolicy` (nested steps included) and the
 * workflow's `metadata.retryPolicy`, as the step body reads them.
 */
import { RESTRICTED_REGEX_MAX_PATTERN_LENGTH } from '../policy/RestrictedLimits';
import { parseRetryPattern, retryOnErrorsOf } from '../execution/RetryPolicy';
import { childStepLists } from './StepTrustValidator';

export const RETRY_PATTERN_TOO_LONG_CODE = 'USER_WORKFLOW_RETRY_PATTERN_TOO_LONG';

export interface IRetryPatternFinding {
  message: string;
  /** e.g. `metadata.retryPolicy.retryOnErrors[0]` or `steps[call].retryPolicy.retryOnErrors[1]`. */
  path: string;
  stepId?: string;
}

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function overlong(policy: unknown, basePath: string, stepId?: string): IRetryPatternFinding[] {
  const findings: IRetryPatternFinding[] = [];
  retryOnErrorsOf(policy).forEach((entry, index) => {
    const pattern = parseRetryPattern(entry);
    if (!pattern || pattern.source.length <= RESTRICTED_REGEX_MAX_PATTERN_LENGTH) return;
    const path = `${basePath}.retryOnErrors[${index}]`;
    findings.push({
      message: `${path}: the pattern is ${pattern.source.length} characters long; restricted workflows allow at most ` +
        `${RESTRICTED_REGEX_MAX_PATTERN_LENGTH}, and a longer one is never evaluated, so the failure is not retried`,
      path,
      ...(stepId ? { stepId } : {}),
    });
  });
  return findings;
}

/** The `retryOnErrors` patterns in a definition that exceed the restricted pattern length. */
export function findOverlongRetryPatterns(definition: unknown): IRetryPatternFinding[] {
  if (!isPlainObject(definition)) return [];
  const findings: IRetryPatternFinding[] = [];
  if (isPlainObject(definition.metadata)) {
    findings.push(...overlong(definition.metadata.retryPolicy, 'metadata.retryPolicy'));
  }

  const seen = new Set<object>();
  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!isPlainObject(step) || seen.has(step)) return;
      seen.add(step);
      const stepId = step.id !== undefined && step.id !== null ? String(step.id) : undefined;
      const stepPath = `${basePath}[${stepId ?? index}]`;
      findings.push(...overlong(step.retryPolicy, `${stepPath}.retryPolicy`, stepId));
      for (const child of childStepLists(step, stepPath)) visit(child.list, child.path);
    });
  };
  visit(definition.steps, 'steps');
  return findings;
}
