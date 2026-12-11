/**
 * Save-time trust check for YAML workflow definitions.
 *
 * `findStepTrustViolations(definition, tier, registry)` lists every step a
 * definition of that tier may not contain. A trusted definition may contain any
 * step, so the list is empty. A restricted definition may contain only steps
 * registered as `safe`; every other step is listed, at any nesting depth and
 * wherever the engine or the step adapter could read nested steps from:
 *
 *   - `steps` on the step itself, and in its `config` and `inputs`
 *     (`for_each`, `while`, `saga` and definitions authored slightly off-spec);
 *   - `thenSteps` / `elseSteps` (`condition`);
 *   - `branches[].steps` (`parallel`);
 *   - `compensate` / `compensateSteps` (`saga`).
 *
 * `inputs` may be an object or the JSON string the designer stores; both are
 * read. A disabled step is still listed: re-enabling it is an edit, but the
 * definition as saved must not hold it.
 *
 * The function is pure: it reads the definition and the registry and changes
 * neither. Wiring it into the save and publish paths happens elsewhere; the
 * run-time guard in YamlStepBody remains the backstop for anything built
 * without it.
 */

import {
  IStepTrustLookup,
  WorkflowTrustTier,
  normaliseWorkflowTier,
  stepNotAllowedMessage,
} from '../types/StepTrust';

export const STEP_NOT_ALLOWED_CODE = 'STEP_NOT_ALLOWED_IN_RESTRICTED_WORKFLOW';

export interface StepTrustViolation {
  /** The step id, or its path when it has none. */
  stepId: string;
  /** The step type as written. */
  stepType: string;
  /** Where the step sits, e.g. `steps[check].config.thenSteps[notify]`. */
  path: string;
  /** `privileged` for a registered privileged type, `unregistered` for an unknown one. */
  reason: 'privileged' | 'unregistered';
  /** Human-readable explanation, suitable for a validation error. */
  message: string;
}

/** Keys under which a step can hold a list of child steps. */
const NESTED_STEP_KEYS = ['steps', 'thenSteps', 'elseSteps', 'compensate', 'compensateSteps'];

export function asObject(value: unknown): Record<string, any> | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

/**
 * Every list of child steps a step holds, with the path to each list. Shared
 * with the expression check (ExpressionSafetyValidator.ts).
 */
export function childStepLists(step: Record<string, any>, stepPath: string): Array<{ list: any[]; path: string }> {
  const sources: Array<{ holder: Record<string, any> | null; path: string }> = [
    { holder: step, path: stepPath },
    { holder: asObject(step.config), path: `${stepPath}.config` },
    { holder: asObject(step.inputs), path: `${stepPath}.inputs` },
  ];
  const lists: Array<{ list: any[]; path: string }> = [];
  for (const { holder, path } of sources) {
    if (!holder) continue;
    for (const key of NESTED_STEP_KEYS) {
      if (Array.isArray(holder[key])) lists.push({ list: holder[key], path: `${path}.${key}` });
    }
    if (Array.isArray(holder.branches)) {
      holder.branches.forEach((branch: any, index: number) => {
        if (branch && typeof branch === 'object' && Array.isArray(branch.steps)) {
          const branchLabel = branch.id ?? branch.name ?? index;
          lists.push({ list: branch.steps, path: `${path}.branches[${branchLabel}].steps` });
        }
      });
    }
  }
  return lists;
}

/**
 * The steps a definition of the given tier may not contain. Empty for a trusted
 * definition, and for a restricted one that uses only safe steps.
 */
export function findStepTrustViolations(
  definition: { steps?: unknown } | null | undefined,
  tier: WorkflowTrustTier,
  registry: IStepTrustLookup & { hasStep?(stepType: string): boolean },
): StepTrustViolation[] {
  if (normaliseWorkflowTier(tier) === 'trusted') return [];

  const violations: StepTrustViolation[] = [];
  // Ancestors on the current path, so an aliased YAML node that refers back to
  // its own parent cannot recurse forever.
  const ancestors = new Set<object>();

  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!step || typeof step !== 'object' || ancestors.has(step)) return;
      const stepPath = `${basePath}[${step.id ?? index}]`;
      const type = step.type;

      // A step with no type is never executed (the adapter skips it).
      if (type !== undefined && type !== null && type !== '') {
        const stepType = String(type);
        if (registry.getStepTrust(stepType) !== 'safe') {
          const registered = typeof registry.hasStep === 'function' ? registry.hasStep(stepType) : true;
          violations.push({
            stepId: String(step.id ?? stepPath),
            stepType,
            path: stepPath,
            reason: registered ? 'privileged' : 'unregistered',
            message: `Step "${step.id ?? stepPath}" (${stepType}) at ${stepPath}: ${stepNotAllowedMessage(stepType, registered)}`,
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
