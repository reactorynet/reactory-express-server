/**
 * Save-time expression check for YAML workflow definitions.
 *
 * `findUnsafeExpressions(definition)` lists every expression in a definition
 * that the safe evaluator (expressions/SafeExpression.ts) would refuse: the
 * `condition` of `condition` and `while` steps and the `items` of `for_each`
 * steps, at any nesting depth, with the step id and the reason. A restricted
 * definition runs these expressions with that evaluator, so each listed
 * expression would fail its run when reached; a save path can reject it
 * first.
 *
 * Expressions are read from `config` and from `inputs` (an object or the JSON
 * string the designer stores), since the builder reads either. Child steps
 * are found wherever the step trust check finds them. A non-string `items`
 * (an array written inline) or `condition` (a literal boolean) is a value,
 * not an expression, and is not checked.
 *
 * The function is pure. Wiring it into the save and publish paths happens
 * elsewhere; the run-time evaluator remains the backstop.
 */

import {
  DEFAULT_SAFE_EXPRESSION_LIMITS,
  SafeExpressionLimits,
  SafeExpressionRefusalReason,
  explainSafeExpressionRefusal,
} from '../expressions/SafeExpression';
import { asObject, childStepLists } from './StepTrustValidator';

export const EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_CODE = 'EXPRESSION_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW';

export interface ExpressionViolation {
  /** The step id, or its path when it has none. */
  stepId: string;
  /** The step type as written. */
  stepType: string;
  /** Where the expression sits, e.g. `steps[loop].config.steps[check].config.condition`. */
  path: string;
  /** The expression's field: `condition` or `items`. */
  field: 'condition' | 'items';
  /** The expression as written. */
  expression: string;
  /** Why the evaluator refuses it. */
  reason: SafeExpressionRefusalReason;
  /** Human-readable explanation, suitable for a validation error. */
  message: string;
}

/** The expression fields of each step type the builder evaluates. */
const EXPRESSION_FIELDS: Record<string, Array<'condition' | 'items'>> = {
  condition: ['condition'],
  while: ['condition'],
  for_each: ['items'],
};

/** Every expression in a definition that the safe evaluator would refuse. */
export function findUnsafeExpressions(
  definition: { steps?: unknown } | null | undefined,
  limits: SafeExpressionLimits = DEFAULT_SAFE_EXPRESSION_LIMITS,
): ExpressionViolation[] {
  const violations: ExpressionViolation[] = [];
  const ancestors = new Set<object>();

  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!step || typeof step !== 'object' || ancestors.has(step)) return;
      const stepPath = `${basePath}[${step.id ?? index}]`;
      const stepType = String(step.type ?? '');
      const fields = Object.prototype.hasOwnProperty.call(EXPRESSION_FIELDS, stepType)
        ? EXPRESSION_FIELDS[stepType]
        : [];

      const holders: Array<{ holder: Record<string, any> | null; path: string }> = [
        { holder: asObject(step.config), path: `${stepPath}.config` },
        { holder: asObject(step.inputs), path: `${stepPath}.inputs` },
      ];
      for (const { holder, path } of holders) {
        if (!holder) continue;
        for (const field of fields) {
          const expression = holder[field];
          if (typeof expression !== 'string' || expression.trim().length === 0) continue;
          const refusal = explainSafeExpressionRefusal(expression, limits);
          if (!refusal) continue;
          const stepId = String(step.id ?? stepPath);
          violations.push({
            stepId,
            stepType,
            path: `${path}.${field}`,
            field,
            expression,
            reason: refusal.reason,
            message: `Step "${stepId}" (${stepType}) at ${path}.${field}: ${refusal.message}`,
          });
        }
      }

      ancestors.add(step);
      for (const child of childStepLists(step, stepPath)) visit(child.list, child.path);
      ancestors.delete(step);
    });
  };

  visit(definition?.steps, 'steps');
  return violations;
}
