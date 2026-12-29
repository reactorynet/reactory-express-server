/**
 * Which workflows a shared run may start (WP-35).
 *
 * A shared run (`workflow/YamlFlow/execution/RunAuthority.ts`) may start, with
 * `invoke_workflow`, only:
 *
 * 1. a user-owned workflow, under the owner check the workflow service makes
 *    for every constraining owner; or
 * 2. a platform workflow an operator marked as safe to start from a shared
 *    run.
 *
 * The mark is `startFromSharedRuns: true`:
 *
 * - on a module's code registration, as a field of the workflow entry;
 * - in a platform YAML definition (module or catalog file), under
 *   `metadata.security`, beside `roles`.
 *
 * Only `true` marks a workflow. Anything else, or no value, or a value that
 * cannot be read, leaves it unmarked. A user-owned definition can never carry
 * the mark: the user store refuses it, and the reader in
 * `services/Workflow/workflowAccess.ts` ignores it on any entry that is, or
 * looks, user-owned.
 *
 * This file is pure: it reads definitions it is given and nothing else.
 */
import { childStepLists } from '../validators/StepTrustValidator';

/** The name of the mark, on a code registration and in `metadata.security`. */
export const SHARED_RUN_START_FIELD = 'startFromSharedRuns';

/** Warning for an `invoke_workflow` target a shared run will not be allowed to start. */
export const INVOKE_TARGET_OWNER_ONLY_CODE = 'INVOKE_TARGET_OWNER_ONLY';

/** Problem for a user-owned definition that names the mark. */
export const SHARED_RUN_START_MARK_IN_DEFINITION_CODE = 'SHARED_RUN_START_MARK_IN_DEFINITION';

/** Refusal of the mark on the platform definition API (designer saves). */
export const SHARED_RUN_START_MARK_NOT_SETTABLE_CODE = 'SHARED_RUN_START_MARK_NOT_SETTABLE';

/** The message for a platform definition saved through the API with the mark. */
export const sharedRunStartMarkNotSettableMessage = (path: string): string =>
  `${path} is set only in the workflow's file on the server or in a module's registration, by an operator, ` +
  'not through the API';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/** True when a YAML definition marks itself with `metadata.security.startFromSharedRuns: true`. */
export function yamlMarksSharedRunStart(definition: unknown): boolean {
  if (!isPlainObject(definition)) return false;
  const metadata = definition.metadata;
  if (!isPlainObject(metadata)) return false;
  const security = metadata.security;
  if (!isPlainObject(security)) return false;
  return security[SHARED_RUN_START_FIELD] === true;
}

/**
 * The places a definition names the mark, with any value: the top level,
 * `metadata` and `metadata.security`. Empty when it names none. Used to refuse
 * the mark where only an operator may set it.
 */
export function sharedRunStartMarkPaths(definition: unknown): string[] {
  if (!isPlainObject(definition)) return [];
  const paths: string[] = [];
  if (hasOwn(definition, SHARED_RUN_START_FIELD)) paths.push(SHARED_RUN_START_FIELD);
  const metadata = definition.metadata;
  if (isPlainObject(metadata)) {
    if (hasOwn(metadata, SHARED_RUN_START_FIELD)) paths.push(`metadata.${SHARED_RUN_START_FIELD}`);
    if (isPlainObject(metadata.security) && hasOwn(metadata.security, SHARED_RUN_START_FIELD)) {
      paths.push(`metadata.security.${SHARED_RUN_START_FIELD}`);
    }
  }
  return paths;
}

export interface IInvokeWorkflowTarget {
  stepId: string;
  /** e.g. `steps[launch]` or `steps[loop].config.steps[call]`. */
  path: string;
  /** The literal target, as the step resolves it: `nameSpace.name@version`, or a bare id. */
  workflowId: string;
}

const isLiteral = (value: unknown): value is string | number =>
  (typeof value === 'string' && value.trim().length > 0 && !value.includes('${')) || typeof value === 'number';

/**
 * The literal target of an `invoke_workflow` step, as `InvokeWorkflowStep`
 * resolves it; null when any part is a template or missing.
 */
function literalTarget(config: unknown): string | null {
  if (!isPlainObject(config)) return null;
  if (config.workflowId !== undefined && config.workflowId !== null && config.workflowId !== '') {
    return isLiteral(config.workflowId) ? String(config.workflowId).trim() : null;
  }
  const { workflowNameSpace, workflowName, workflowVersion } = config;
  if (!isLiteral(workflowNameSpace) || !isLiteral(workflowName)) return null;
  if (workflowVersion !== undefined && workflowVersion !== null && workflowVersion !== '' && !isLiteral(workflowVersion)) return null;
  const version = workflowVersion !== undefined && workflowVersion !== null && workflowVersion !== '' ? String(workflowVersion) : '1.0.0';
  return `${String(workflowNameSpace).trim()}.${String(workflowName).trim()}@${version.trim()}`;
}

/** Every `invoke_workflow` step with a literal target, nested steps included. */
export function findLiteralInvokeTargets(definition: { steps?: unknown } | null | undefined): IInvokeWorkflowTarget[] {
  const targets: IInvokeWorkflowTarget[] = [];
  const ancestors = new Set<object>();
  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!step || typeof step !== 'object' || ancestors.has(step)) return;
      const stepPath = `${basePath}[${step.id ?? index}]`;
      if (step.type === 'invoke_workflow') {
        const workflowId = literalTarget(step.config);
        if (workflowId) targets.push({ stepId: String(step.id ?? stepPath), path: stepPath, workflowId });
      }
      ancestors.add(step);
      for (const child of childStepLists(step, stepPath)) visit(child.list, child.path);
      ancestors.delete(step);
    });
  };
  visit(definition?.steps, 'steps');
  return targets;
}

/** The warning for a target a shared run of this workflow will not be allowed to start. */
export function invokeTargetOwnerOnlyMessage(target: IInvokeWorkflowTarget): string {
  return `Step "${target.stepId}" at ${target.path}: ${target.workflowId} starts only in runs you start yourself. ` +
    'When someone you share this workflow with runs it, the step is refused: a run started by someone other than ' +
    'the owner may start only workflows owned by a person, or platform workflows an operator marked as safe to ' +
    'start from such runs.';
}
