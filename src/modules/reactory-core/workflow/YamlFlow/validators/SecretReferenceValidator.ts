/**
 * Save-time check of a definition's secret references.
 *
 * `findSecretReferenceViolations(definition, registry)` lists, for every step
 * at any nesting depth (the same child lists the trust check walks):
 *
 *   - `not_accepted`  a `${secrets.NAME}` reference in a step whose type does
 *                     not accept secrets (registered without `acceptsSecrets`),
 *                     and `secrets` used in a condition, loop or event-key
 *                     expression, which can never read one;
 *   - `undeclared`    a reference to a name the definition's `secrets` block
 *                     does not declare;
 *   - `malformed`     a reference that is not `${secrets.NAME}` with a valid
 *                     keychain name (`${secrets.}`, `${secrets["x"]}`,
 *                     `${'a' + secrets.B}`, ...).
 *
 * Problems in the `secrets` block itself are listed as `invalid_declaration`,
 * with `stepId` empty.
 *
 * Input markers (`{ "$secret": "NAME" }`) belong to a run's inputs, not to the
 * definition, so they cannot be checked here; the engine checks them when the
 * step runs.
 *
 * The function is pure. Wiring it into the save and publish paths happens in
 * a later package; the run-time check in YamlStepBody is the backstop.
 */

import { asObject, childStepLists } from './StepTrustValidator';
import {
  ISecretAcceptanceLookup,
  isValidSecretReferenceName,
  scanStepTemplates,
  usesSecretsRoot,
} from '../secrets/SecretReferences';

export const SECRET_REFERENCE_INVALID_CODE = 'SECRET_REFERENCE_INVALID';

export type SecretReferenceViolationReason = 'not_accepted' | 'undeclared' | 'malformed' | 'invalid_declaration';

export interface SecretReferenceViolation {
  /** The step id, or its path when it has none. Empty for a declaration problem. */
  stepId: string;
  /** The step type as written. Empty for a declaration problem. */
  stepType: string;
  /** Where the problem sits, e.g. `steps[loop].config.steps[call]` or `secrets[2]`. */
  path: string;
  reason: SecretReferenceViolationReason;
  /** The secret name, when the problem concerns one. */
  name?: string;
  /** The offending text, for a malformed reference. */
  reference?: string;
  /** Human-readable explanation, suitable for a validation error. */
  message: string;
}

/** The expression fields the builder evaluates, per step type. */
const EXPRESSION_FIELDS: Record<string, string[]> = {
  condition: ['condition'],
  while: ['condition'],
  for_each: ['items'],
  wait_event: ['eventKey'],
};

/** The names a definition declares, and the problems with its declaration block. */
function readDeclarations(secrets: unknown): { names: Set<string>; problems: SecretReferenceViolation[] } {
  const names = new Set<string>();
  const problems: SecretReferenceViolation[] = [];
  const problem = (path: string, message: string, name?: string): void => {
    problems.push({ stepId: '', stepType: '', path, reason: 'invalid_declaration', name, message });
  };
  if (secrets === undefined || secrets === null) return { names, problems };
  if (!Array.isArray(secrets)) {
    problem('secrets', 'The secrets block must be a list of { name, description, required }.');
    return { names, problems };
  }
  secrets.forEach((entry, index) => {
    const path = `secrets[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problem(path, `${path} must be an object with a name.`);
      return;
    }
    const { name, description, required } = entry as Record<string, unknown>;
    if (!isValidSecretReferenceName(name)) {
      problem(
        path,
        `${path} has no valid name: a secret name is 1-128 letters, digits, "_", "-" or ".", starting with a letter, digit or "_".`,
      );
      return;
    }
    if (names.has(name)) problem(path, `Secret "${name}" is declared more than once.`, name);
    if (description !== undefined && typeof description !== 'string') {
      problem(path, `The description of secret "${name}" must be text.`, name);
    }
    if (required !== undefined && typeof required !== 'boolean') {
      problem(path, `"required" on secret "${name}" must be true or false.`, name);
    }
    const extra = Object.keys(entry).filter((key) => !['name', 'description', 'required'].includes(key));
    if (extra.length > 0) {
      problem(path, `Secret "${name}" has unknown fields: ${extra.join(', ')}. A declaration never holds a value.`, name);
    }
    names.add(name);
  });
  return { names, problems };
}

/** The expression strings of a condition, loop or event wait. */
function expressionTexts(step: Record<string, any>, stepType: string): string[] {
  const fields = EXPRESSION_FIELDS[stepType];
  if (!fields) return [];
  const holders = [step, asObject(step.config), asObject(step.inputs)];
  const texts: string[] = [];
  for (const holder of holders) {
    if (!holder) continue;
    for (const field of fields) {
      if (typeof holder[field] === 'string') texts.push(holder[field]);
    }
  }
  return texts;
}

/** Every secret reference problem in a definition. Empty when there is none. */
export function findSecretReferenceViolations(
  definition: { steps?: unknown; secrets?: unknown } | null | undefined,
  registry: ISecretAcceptanceLookup,
): SecretReferenceViolation[] {
  const { names: declared, problems } = readDeclarations(definition?.secrets);
  const violations: SecretReferenceViolation[] = [...problems];
  const ancestors = new Set<object>();

  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!step || typeof step !== 'object' || ancestors.has(step)) return;
      const stepPath = `${basePath}[${step.id ?? index}]`;
      const stepId = String(step.id ?? stepPath);
      const stepType = String(step.type ?? '');
      const label = `Step "${stepId}" (${stepType || 'no type'}) at ${stepPath}`;
      const push = (reason: SecretReferenceViolationReason, message: string, extra: Partial<SecretReferenceViolation> = {}) =>
        violations.push({ stepId, stepType, path: stepPath, reason, message: `${label}: ${message}`, ...extra });

      const scan = scanStepTemplates(step);
      const accepts = stepType !== '' && registry.acceptsSecrets(stepType);
      for (const name of scan.names) {
        if (!accepts) {
          push('not_accepted', `the "${stepType}" step type does not accept secrets, but the step refers to "${name}"`, { name });
        }
        if (!declared.has(name)) {
          push('undeclared', `secret "${name}" is not declared in the definition's secrets block`, { name });
        }
      }
      for (const reference of scan.malformed) {
        push('malformed', `"${reference}" is not a valid secret reference; write \${secrets.NAME}`, { reference });
      }
      for (const text of expressionTexts(step, stepType)) {
        if (usesSecretsRoot(text) && !text.includes('${')) {
          push('not_accepted', `the expression "${text}" uses secrets; a condition, loop or event key cannot read a secret`, {
            reference: text,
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
