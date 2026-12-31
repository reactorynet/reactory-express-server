/**
 * The checks a user-owned draft is put through when it is saved and before it
 * is published (WP-32).
 *
 * A draft is checked exactly as the runner will check the version published
 * from it (`validateUserWorkflowDefinition`): its YAML is stamped with the
 * workflow's namespace, name and a version, the way `WorkflowDefinitionStore.publish`
 * stamps it, and then parsed, schema-validated and put through the three
 * checks of the restricted tier (steps, expressions, secret references). The
 * step count limit is checked as well.
 *
 * Saving keeps the draft whatever the result, so an author never loses work,
 * and returns the problems. Publishing is refused while any problem remains.
 *
 * Warnings never stop a publish. Besides the parser's own, each
 * `${secrets.NAME}` reference is a warning: it resolves only in runs the owner
 * starts (`findOwnerOnlySecretReferences`). So is each `invoke_workflow` step
 * whose literal target a shared run will not be allowed to start, when the
 * caller passes `invokeTargetStartsInSharedRuns`.
 *
 * A `retryOnErrors` pattern (`/…/`) longer than a restricted run allows, on a
 * step or on `metadata.retryPolicy`, is a problem: at run time it can never be
 * evaluated, so the failure it filters would never be retried
 * (`YamlFlow/validators/RetryPatternValidator.ts`).
 *
 * A draft that names `startFromSharedRuns` (an operator's mark for platform
 * workflows, `YamlFlow/policy/SharedRunStartPolicy.ts`) has a problem: no
 * user-owned definition may carry it. So does a draft that names a promotion
 * field (`promotionChecks.ts`): only a promotion sets the tier (WP-34).
 *
 * A promotion checks the content with `tier: 'trusted'`, which drops the
 * findings a promotion lifts and keeps every other.
 *
 * The result also carries what a saved draft records from its YAML: the
 * secrets the definition declares (`secrets:`), which nobody sets directly.
 */
import YAML from 'yaml';
import { YamlFlowParser } from '../YamlFlow/YamlFlowParser';
import type { WorkflowSecretDeclaration } from '../YamlFlow/types/WorkflowDefinition';
import { childStepLists } from '../YamlFlow/validators/StepTrustValidator';
import {
  SECRET_REFERENCE_OWNER_ONLY_CODE,
  findOwnerOnlySecretReferences,
} from '../YamlFlow/validators/SharedRunSecretValidator';
import {
  INVOKE_TARGET_OWNER_ONLY_CODE,
  SHARED_RUN_START_FIELD,
  SHARED_RUN_START_MARK_IN_DEFINITION_CODE,
  findLiteralInvokeTargets,
  invokeTargetOwnerOnlyMessage,
  sharedRunStartMarkPaths,
} from '../YamlFlow/policy/SharedRunStartPolicy';
import { RETRY_PATTERN_TOO_LONG_CODE, findOverlongRetryPatterns } from '../YamlFlow/validators/RetryPatternValidator';
import type { IWorkflowSecretRequirement } from '../../models/WorkflowDefinition';
import { PROMOTION_FINDING_CODES, promotionFieldPaths } from './promotionChecks';
import type { WorkflowDefinitionRecord } from './WorkflowDefinitionStore';
import {
  USER_WORKFLOW_PROBLEM_CODES,
  validateUserWorkflowDefinition,
  type IUserWorkflowProblem,
  type UserWorkflowStepLookup,
} from './userWorkflowValidation';

/** Codes of the problems only a draft check reports. */
export const DRAFT_PROBLEM_CODES = {
  YAML_PARSE_ERROR: 'YAML_PARSE_ERROR',
  NOT_A_WORKFLOW: 'NOT_A_WORKFLOW',
  TOO_MANY_STEPS: 'USER_WORKFLOW_TOO_MANY_STEPS',
  SHARED_RUN_START_MARK_IN_DEFINITION: SHARED_RUN_START_MARK_IN_DEFINITION_CODE,
  PROMOTION_FIELD_IN_DEFINITION: PROMOTION_FINDING_CODES.PROMOTION_FIELD_IN_DEFINITION,
  RETRY_PATTERN_TOO_LONG: RETRY_PATTERN_TOO_LONG_CODE,
} as const;

/** The version a draft is stamped with for checking when nothing is published yet. */
export const DRAFT_CHECK_VERSION = '1.0.0';

export interface IDraftCheckInput {
  /** The draft as stored, or as it is about to be stored. */
  record: Pick<WorkflowDefinitionRecord, 'nameSpace' | 'name' | 'yaml' | 'ownerId' | 'clientId' | 'clientKey'>
    & Partial<WorkflowDefinitionRecord>;
  /** The version to stamp: the one a publish would get. */
  version?: string;
  /** Step registry the checks read trust and secret acceptance from. */
  steps: UserWorkflowStepLookup;
  /** The most steps allowed; null for no limit. */
  maxSteps?: number | null;
  /**
   * Whether a shared run will be allowed to start a literal `invoke_workflow`
   * target, as the caller may know it. A target it answers false for gets a
   * warning. Leave out to skip the warning.
   */
  invokeTargetStartsInSharedRuns?: (workflowId: string) => boolean;
  /**
   * `trusted` only when a workflow administrator is promoting the content
   * (WP-34): the findings a promotion lifts are dropped (`promotionChecks.ts`).
   * Anything else checks as restricted.
   */
  tier?: 'restricted' | 'trusted';
}

export interface IDraftCheckResult {
  /** True when nothing stops the draft from being published. */
  ok: boolean;
  problems: IUserWorkflowProblem[];
  /** Validator warnings; never stop a publish. */
  warnings: IUserWorkflowProblem[];
  /** Steps in the definition, nested ones included; null when the YAML does not parse. */
  stepCount: number | null;
  /** The secrets the YAML declares; null when the YAML does not parse. */
  secrets: IWorkflowSecretRequirement[] | null;
}

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

/** Steps in a definition's `steps`, nested ones included, each counted once. */
export function countDefinitionSteps(definition: { steps?: unknown } | null | undefined): number {
  let count = 0;
  const seen = new Set<object>();
  const visit = (list: unknown, basePath: string): void => {
    if (!Array.isArray(list)) return;
    list.forEach((step, index) => {
      if (!step || typeof step !== 'object' || seen.has(step)) return;
      seen.add(step);
      count += 1;
      const stepPath = `${basePath}[${(step as any).id ?? index}]`;
      for (const child of childStepLists(step as Record<string, any>, stepPath)) visit(child.list, child.path);
    });
  };
  visit(definition?.steps, 'steps');
  return count;
}

/** The secrets a parsed YAML mapping declares, as the store keeps them. */
export function declaredSecrets(data: { secrets?: unknown } | null | undefined): IWorkflowSecretRequirement[] {
  const declared = Array.isArray(data?.secrets) ? (data?.secrets as WorkflowSecretDeclaration[]) : [];
  const seen = new Set<string>();
  const result: IWorkflowSecretRequirement[] = [];
  for (const entry of declared) {
    const name = entry && typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push({
      name,
      description: typeof entry.description === 'string' ? entry.description : null,
      required: entry.required !== false,
    });
  }
  return result;
}

const toProblem = (error: { code?: unknown; message?: unknown; path?: unknown }, fallbackCode: string): IUserWorkflowProblem => ({
  code: text(error.code) || fallbackCode,
  message: text(error.message),
  ...(error.path ? { path: text(error.path) } : {}),
});

/**
 * Check a draft. Pure apart from parsing: reads nothing from the database.
 */
export function checkWorkflowDraft(input: IDraftCheckInput): IDraftCheckResult {
  const { record, steps } = input;
  const version = input.version || DRAFT_CHECK_VERSION;
  const fail = (problems: IUserWorkflowProblem[]): IDraftCheckResult => ({
    ok: false, problems, warnings: [], stepCount: null, secrets: null,
  });

  let document: YAML.Document;
  try {
    document = YAML.parseDocument(text(record.yaml));
  } catch (error) {
    return fail([{ code: DRAFT_PROBLEM_CODES.YAML_PARSE_ERROR, message: text((error as Error)?.message) }]);
  }
  if (document.errors.length > 0) {
    return fail(document.errors.map((error) => ({ code: DRAFT_PROBLEM_CODES.YAML_PARSE_ERROR, message: error.message })));
  }
  const data = document.toJSON();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return fail([{
      code: DRAFT_PROBLEM_CODES.NOT_A_WORKFLOW,
      message: 'A workflow definition is a YAML mapping with steps',
    }]);
  }

  // Stamp it as the store's publish does, so the identity checks pass and
  // every other check sees what the published version will hold.
  document.set('nameSpace', record.nameSpace);
  document.set('name', record.name);
  document.set('version', version);
  const stamped = String(document);

  const secrets = declaredSecrets(data as Record<string, unknown>);
  const stepCount = countDefinitionSteps(data as Record<string, unknown>);

  const warnings: IUserWorkflowProblem[] = [];
  try {
    const parsed = new YamlFlowParser().parseFromString(stamped);
    (parsed.warnings || []).forEach((warning) => warnings.push(toProblem(warning, 'WARNING')));
    if (parsed.workflow) {
      findOwnerOnlySecretReferences(parsed.workflow).forEach((finding) => warnings.push({
        code: SECRET_REFERENCE_OWNER_ONLY_CODE,
        message: finding.message,
        path: finding.path,
        stepId: finding.stepId,
      }));
      const startsInSharedRuns = input.invokeTargetStartsInSharedRuns;
      if (startsInSharedRuns) {
        findLiteralInvokeTargets(parsed.workflow).forEach((target) => {
          if (startsInSharedRuns(target.workflowId)) return;
          warnings.push({
            code: INVOKE_TARGET_OWNER_ONLY_CODE,
            message: invokeTargetOwnerOnlyMessage(target),
            path: target.path,
            stepId: target.stepId,
          });
        });
      }
    }
  } catch {
    // The validation below reports a definition the parser cannot read.
  }

  const validation = validateUserWorkflowDefinition({
    ...record,
    version,
    yaml: stamped,
  } as WorkflowDefinitionRecord, steps, { tier: input.tier === 'trusted' ? 'trusted' : 'restricted' });
  const problems: IUserWorkflowProblem[] = validation.ok === false ? [...validation.problems] : [];

  sharedRunStartMarkPaths(data).forEach((path) => problems.push({
    code: DRAFT_PROBLEM_CODES.SHARED_RUN_START_MARK_IN_DEFINITION,
    message: `${path}: ${SHARED_RUN_START_FIELD} is an operator's mark for platform workflows and cannot be set ` +
      'on a workflow you own',
    path,
  }));

  promotionFieldPaths(data).forEach((path) => problems.push({
    code: DRAFT_PROBLEM_CODES.PROMOTION_FIELD_IN_DEFINITION,
    message: `${path}: the trust tier and promotion of a workflow you own are set only by a workflow administrator's ` +
      'promotion, never in the definition',
    path,
  }));

  findOverlongRetryPatterns(data).forEach((finding) => problems.push({
    code: DRAFT_PROBLEM_CODES.RETRY_PATTERN_TOO_LONG,
    message: finding.message,
    path: finding.path,
    ...(finding.stepId ? { stepId: finding.stepId } : {}),
  }));

  if (input.maxSteps !== undefined && input.maxSteps !== null && stepCount > input.maxSteps) {
    problems.push({
      code: DRAFT_PROBLEM_CODES.TOO_MANY_STEPS,
      message: `The definition has ${stepCount} steps; the limit is ${input.maxSteps}`,
    });
  }

  return { ok: problems.length === 0, problems, warnings, stepCount, secrets };
}

export { USER_WORKFLOW_PROBLEM_CODES };
