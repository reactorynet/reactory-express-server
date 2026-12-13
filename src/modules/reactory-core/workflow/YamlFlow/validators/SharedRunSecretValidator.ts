/**
 * Save-time checks of a user-owned definition against the rules of a shared
 * run (execution/RunAuthority.ts): a run of a workflow by someone other than
 * its owner resolves only the secrets its starter hands over.
 *
 * - `findLiteralSecretMarkers(definition)`: a `{ "$secret": "NAME" }` marker
 *   written anywhere in the definition (an input default, a step's
 *   configuration, the input of an `invoke_workflow` step, a value a step sets,
 *   or the JSON text the designer stores for a step's inputs). A marker is how a
 *   person starting a workflow hands over a secret; one written by the author
 *   is never resolved in a shared run and stops a publish.
 * - `findOwnerOnlySecretReferences(definition)`: each `${secrets.NAME}` in a
 *   step. Such a reference resolves only in runs the owner starts, so it is a
 *   warning: the author should ask for the secret as an input instead if the
 *   workflow is to be shared.
 *
 * Both are pure.
 */
import { childStepLists } from './StepTrustValidator';
import { isSecretMarker, scanStepTemplates } from '../secrets/SecretReferences';

export const SECRET_MARKER_IN_DEFINITION_CODE = 'SECRET_MARKER_IN_DEFINITION';
export const SECRET_REFERENCE_OWNER_ONLY_CODE = 'SECRET_REFERENCE_OWNER_ONLY';

export interface SharedRunSecretFinding {
  /** The step the finding is in; empty when it is outside the steps. */
  stepId: string;
  /** Where in the definition, e.g. `inputs.token.default` or `steps[call].config.input`. */
  path: string;
  /** The secret name, when one is named. */
  name?: string;
  message: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** A string holding JSON (the designer's `inputs` text), parsed; otherwise undefined. */
function parsedJsonText(value: string): unknown {
  if (!value.includes('$secret')) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const markerName = (marker: Record<string, unknown>): string | undefined =>
  (typeof marker.$secret === 'string' ? marker.$secret : undefined);

/** Every literal secret marker in a definition. Empty when there is none. */
export function findLiteralSecretMarkers(definition: unknown): SharedRunSecretFinding[] {
  const findings: SharedRunSecretFinding[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown, path: string, stepId: string): void => {
    if (typeof node === 'string') {
      const parsed = parsedJsonText(node);
      if (parsed !== undefined) walk(parsed, path, stepId);
      return;
    }
    if (!node || typeof node !== 'object' || seen.has(node as object)) return;
    if (isSecretMarker(node)) {
      const name = markerName(node as unknown as Record<string, unknown>);
      findings.push({
        stepId,
        path,
        ...(name ? { name } : {}),
        message:
          `${stepId ? `Step "${stepId}" at ${path}` : path}: a secret marker ({ "$secret": ${name ? `"${name}"` : '...'} }) is ` +
          'written in the definition. Only the person starting a workflow passes a secret in; declare an input for it instead.',
      });
      return;
    }
    seen.add(node as object);
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        const id = isPlainObject(item) && typeof item.type === 'string' && item.id !== undefined ? String(item.id) : null;
        walk(item, `${path}[${id ?? index}]`, id ?? stepId);
      });
    } else {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        walk(value, path ? `${path}.${key}` : key, stepId);
      }
    }
    seen.delete(node as object);
  };
  walk(definition, '', '');
  return findings;
}

/** Every `${secrets.NAME}` reference in a definition's steps, one finding per step and name. */
export function findOwnerOnlySecretReferences(definition: { steps?: unknown } | null | undefined): SharedRunSecretFinding[] {
  const findings: SharedRunSecretFinding[] = [];
  const ancestors = new Set<object>();
  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!step || typeof step !== 'object' || ancestors.has(step)) return;
      const stepPath = `${basePath}[${step.id ?? index}]`;
      const stepId = String(step.id ?? stepPath);
      for (const name of scanStepTemplates(step).names) {
        findings.push({
          stepId,
          path: stepPath,
          name,
          message:
            `Step "${stepId}" at ${stepPath}: \${secrets.${name}} resolves only in runs you start yourself. For anyone ` +
            'you share this workflow with, the step fails; to let them use their own secret, declare an input and ' +
            `have them pass { "$secret": "${name}" } when they start or schedule it.`,
        });
      }
      ancestors.add(step);
      for (const child of childStepLists(step, stepPath)) visit(child.list, child.path);
      ancestors.delete(step);
    });
  };
  visit(definition?.steps, 'steps');
  return findings;
}
