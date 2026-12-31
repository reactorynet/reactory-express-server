/**
 * User-owned workflow definitions through the workflow service (WP-32).
 *
 * `ReactoryWorkflowService` keeps one thin method per operation and calls
 * this file, as it does `ownedSchedules.ts` for personal schedules. The
 * store (`WorkflowDefinitionStore`) holds the documents and the runner's
 * loader (`UserWorkflowDefinitions`) the registry; this file decides who may
 * do what and keeps the two in step.
 *
 * **Who may author (decision D1).** Creating, saving and publishing need the
 * `WORKFLOW_AUTHOR` role, or a workflow administrator role (ADMIN,
 * WORKFLOW_ADMIN) or a platform role, in the caller's current client.
 * `WORKFLOW_AUTHOR` counts in any enabled membership of that client.
 *
 * **Who may act on a definition.** Its owner, and a workflow administrator of
 * its client: the access service's `edit` permission for the draft and its
 * source, `manage` for disable, enable, delete and sharing. People a
 * workflow is shared with hold neither (decision D6): they read and run its
 * published versions through the registry, never its draft. Anyone else, a
 * workflow administrator of another client included, gets the same "not
 * found" whether or not the definition exists. An owner who no longer holds
 * the author role can still read, disable, enable, delete and share their
 * definitions, but not save or publish.
 *
 * **What a caller cannot set.** The namespace (`user-<ownerId>`), the client
 * (the caller's current client), the owner (the caller) and the trust tier
 * (restricted; only a workflow administrator's promotion, `userPromotion.ts`,
 * writes a trusted version). An input that names any of them is refused, and
 * so is YAML that names a promotion field. The namespace, name and version
 * written in the YAML are replaced on publish.
 *
 * **Checks.** Saving runs the draft checks (`draftChecks.ts`) and stores the
 * draft whatever they find; publishing is refused while any problem remains.
 * The limits for non-administrators are in `definitionLimits.ts`.
 *
 * **After a change.** Publishing registers the new version on this server at
 * once; disable, enable, delete and sharing changes refresh the registry
 * entries of the workflow at once. Other servers follow on their next sync.
 *
 * **Audit (decision D7).** Create, publish, disable, enable, delete, every
 * sharing change, a promotion and its withdrawal are recorded, and so is a
 * workflow administrator opening a private definition that is not theirs. A caller refused a definition by name
 * is recorded as `workflow_access.denied` (`accessRefusals.ts`).
 *
 * **Switch (WP-62).** While the caller's current client has not turned
 * user-owned workflows on (`workflow.definitions.enabled`, see
 * `workflow/definitions/userWorkflowsSwitch.ts`), every operation here refuses
 * with `UserWorkflowsNotEnabledError`, whatever roles the caller holds.
 */
import Reactory from '@reactorynet/reactory-core';
import { BadRequestError, InsufficientPermissions, RecordNotFoundError } from '@reactory/server-core/exceptions';
import { assertUserWorkflowsEnabled } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowsSwitch';
import { auditAccessRefusal } from './accessRefusals';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlFlowParser';
import type { WorkflowAccessService } from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import type {
  IWorkflowAccess,
  IWorkflowAccessDecision,
  IWorkflowAccessResource,
  IWorkflowPrincipal,
  WorkflowPermission,
} from '@reactory/server-modules/reactory-core/workflow/access/types';
import type { UserWorkflowDefinitions } from '@reactory/server-modules/reactory-core/workflow/definitions/UserWorkflowDefinitions';
import {
  WorkflowDefinitionStore,
  WorkflowDefinitionStoreError,
  isValidWorkflowName,
  type WorkflowDefinitionRecord,
  type WorkflowDefinitionRef,
} from '@reactory/server-modules/reactory-core/workflow/definitions/WorkflowDefinitionStore';
import {
  bumpPatchVersion,
  compareDefinitionVersions,
  isValidDefinitionVersion,
  newestDefinitionVersion,
  INITIAL_WORKFLOW_VERSION,
} from '@reactory/server-modules/reactory-core/workflow/definitions/versions';
import YAML from 'yaml';
import { checkWorkflowDraft, declaredSecrets, type IDraftCheckResult } from '@reactory/server-modules/reactory-core/workflow/definitions/draftChecks';
import {
  SHARED_RUN_START_FIELD,
  sharedRunStartMarkPaths,
} from '@reactory/server-modules/reactory-core/workflow/YamlFlow/policy/SharedRunStartPolicy';
import {
  isUserOwnedWorkflowEntry,
  USER_WORKFLOW_NAMESPACE_PREFIX,
} from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowEntry';
import {
  definitionSourceBytes,
  readClientDefinitionLimits,
  type IDefinitionLimits,
} from '@reactory/server-modules/reactory-core/workflow/definitions/definitionLimits';
import type { IUserWorkflowProblem } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowValidation';
import { isWorkflowAdminPrincipal } from '@reactory/server-modules/reactory-core/workflow/Scheduler/scheduleOwner';
import type { IWorkflowSecretRequirement } from '@reactory/server-modules/reactory-core/models/WorkflowDefinition';
import {
  findStartTarget,
  isHiddenWorkflow,
  registeredWorkflowId,
  startableFromSharedRuns,
  userWorkflowAccess,
  workflowAccessResource,
  workflowOriginOf,
  type IRegisteredWorkflowEntry,
} from './workflowAccess';
import { checkWorkflowSharing, type IWorkflowSharingInput } from './userDefinitionSharing';
import { promotionFieldPaths } from '@reactory/server-modules/reactory-core/workflow/definitions/promotionChecks';
import {
  assertMayPromoteDefinition,
  promoteUserWorkflow,
  promotionView,
  versionTierView,
  withdrawUserWorkflowPromotion,
  type IPromoteUserWorkflowInput,
  type IPromoteUserWorkflowResult,
  type IPromotionHost,
  type IUserWorkflowPromotionView,
} from './userPromotion';

/* ------------------------------------------------------------------------- */
/* Constants                                                                 */
/* ------------------------------------------------------------------------- */

/** The per-client role that lets a user author workflows (decision D1). */
export const WORKFLOW_AUTHOR_ROLE = 'WORKFLOW_AUTHOR';

export const DEFINITION_AUDIT_SOURCE = 'core.ReactoryWorkflowService';
export const DEFINITION_AUDIT_RESOURCE = 'workflow_definition';
export const DEFINITION_AUDIT_ACTIONS = Object.freeze({
  create: 'workflow_definition.create',
  publish: 'workflow_definition.publish',
  disable: 'workflow_definition.disable',
  enable: 'workflow_definition.enable',
  delete: 'workflow_definition.delete',
  share: 'workflow_definition.share',
  adminRead: 'workflow_definition.admin_read',
  promote: 'workflow_definition.promote',
  withdrawPromotion: 'workflow_definition.promotion_withdraw',
});

/** Input fields the server sets itself. An input that names one is refused. */
export const SERVER_SET_DEFINITION_FIELDS: readonly string[] = Object.freeze([
  'nameSpace', 'namespace', 'clientId', 'clientKey', 'client', 'partner', 'ownerId', 'owner', 'trustTier', 'tier', 'origin',
  SHARED_RUN_START_FIELD,
  'promotion', 'promotedBy', 'promotedAt',
]);

const PERMISSIONS: WorkflowPermission[] = ['view', 'execute', 'schedule', 'edit', 'manage'];

const OWNER_NAMESPACE = /^user-([0-9a-f]{24})$/;

/** The GraphQL enum values. */
export const WORKFLOW_SCOPES = ['ALL', 'MINE', 'SHARED_WITH_ME', 'PLATFORM'] as const;
export type WorkflowScope = typeof WORKFLOW_SCOPES[number];

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

export interface ICreateUserWorkflowInput {
  name: string;
  yaml?: string | null;
  designer?: string | null;
  title?: string | null;
  description?: string | null;
  tags?: string[] | null;
}

export interface ISaveUserWorkflowDraftInput {
  yaml?: string | null;
  designer?: string | null;
  title?: string | null;
  description?: string | null;
  tags?: string[] | null;
}

export interface IUserWorkflowListFilter {
  /** Another owner's definitions: workflow administrators only. */
  ownerId?: string | null;
  /** Every owner's definitions in the client: workflow administrators only. */
  allOwners?: boolean | null;
  /** `DRAFT`, `PUBLISHED` or `DISABLED`: the workflow's overall status. */
  status?: string | null;
  /** Matched against name, title and tags, case ignored. */
  searchString?: string | null;
}

export type UserWorkflowStatus = 'DRAFT' | 'PUBLISHED' | 'DISABLED';

export type UserWorkflowRegistration = 'REGISTERED' | 'REJECTED' | 'RETIRED' | 'NOT_LOADED';

export interface IUserWorkflowVersionView {
  version: string;
  workflowId: string;
  status: 'PUBLISHED' | 'DISABLED';
  createdAt: Date | null;
  updatedAt: Date | null;
  /** Whether this server holds it in its registry, and why not. */
  registration: UserWorkflowRegistration;
  /** Why the runner refused it, when it did. */
  problems: IUserWorkflowProblem[];
  /** The tier this version is built with: TRUSTED only for a version a promotion created and that still holds. */
  trustTier: 'TRUSTED' | 'RESTRICTED';
  contentHash: string | null;
  /** Who promoted it and when; null for a version the owner published. */
  promotion: IUserWorkflowPromotionView | null;
}

/** A user-owned workflow as its owner or a workflow administrator sees it. */
export interface IUserWorkflowView {
  id: string;
  nameSpace: string;
  name: string;
  title: string | null;
  description: string | null;
  tags: string[];
  ownerId: string;
  clientId: string;
  clientKey: string;
  origin: 'USER';
  /** The tier a publish of the draft gets: always RESTRICTED. Each version carries its own. */
  trustTier: 'RESTRICTED';
  status: UserWorkflowStatus;
  /** The draft's content hash: what a workflow administrator names to promote the draft. */
  contentHash: string | null;
  yaml: string;
  designer: string | null;
  latestVersion: string | null;
  hasUnpublishedChanges: boolean;
  versions: IUserWorkflowVersionView[];
  problems: IUserWorkflowProblem[];
  warnings: IUserWorkflowProblem[];
  secrets: IWorkflowSecretRequirement[];
  access: IWorkflowAccessView;
  myPermissions: string[];
  createdAt: Date | null;
  updatedAt: Date | null;
  updatedBy: string | null;
}

/** Sharing settings as the API returns them. */
export interface IWorkflowAccessView {
  visibility: 'PRIVATE' | 'SHARED';
  clients: string[];
  roles: string[];
  organizations: string[];
  businessUnits: string[];
  teams: string[];
  users: string[];
}

export interface IPublishUserWorkflowResult {
  /** False when problems stopped the publish; nothing was written. */
  published: boolean;
  /** False when the content equalled the newest published version. */
  created: boolean;
  version: string | null;
  workflowId: string | null;
  /** Whether this server registered the version. */
  registered: boolean;
  problems: IUserWorkflowProblem[];
  warnings: IUserWorkflowProblem[];
  /** Oldest versions deleted to stay within the version limit. */
  removedVersions: string[];
  definition: IUserWorkflowView;
}

export interface IUserDefinitionDependencies {
  context: Reactory.Server.IReactoryContext;
  access: () => WorkflowAccessService;
  /** The runner's loader. Throws when user-owned definitions are off. */
  definitions: () => Promise<UserWorkflowDefinitions>;
  /** The runner's registry, for each version's registration state. */
  registry: () => Promise<IRegisteredWorkflowEntry[]>;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const hex = (value: unknown): string => (value === undefined || value === null ? '' : String(value).toLowerCase());

/** The owner id a user namespace names, or null. */
export const ownerOfUserNamespace = (nameSpace: unknown): string | null => {
  const match = typeof nameSpace === 'string' ? OWNER_NAMESPACE.exec(nameSpace.trim().toLowerCase()) : null;
  return match ? match[1] : null;
};

/** Whether the principal may author workflows in its current client (decision D1). */
export function isWorkflowAuthor(principal: IWorkflowPrincipal | null | undefined): boolean {
  if (!principal?.userId) return false;
  if (isWorkflowAdminPrincipal(principal)) return true;
  return principal.memberships.some((membership) => membership.roles.includes(WORKFLOW_AUTHOR_ROLE));
}

/** Refuse an input that names a field the server sets. */
export function assertNoServerSetFields(input: unknown): void {
  if (!input || typeof input !== 'object') return;
  const named = SERVER_SET_DEFINITION_FIELDS.filter((field) => (input as Record<string, unknown>)[field] !== undefined);
  if (named.length > 0) {
    throw new BadRequestError(`${named.join(', ')} ${named.length === 1 ? 'is' : 'are'} set by the server and cannot be given`);
  }
}

/**
 * Refuse YAML that names `startFromSharedRuns`, the operator's mark for
 * platform workflows: a user-owned definition never carries it. YAML that does
 * not parse is left to the draft checks.
 */
export function assertNoSharedRunStartMark(yaml: unknown): void {
  if (typeof yaml !== 'string' || !yaml.includes(SHARED_RUN_START_FIELD)) return;
  let data: unknown;
  try {
    data = YAML.parse(yaml);
  } catch {
    return;
  }
  const paths = sharedRunStartMarkPaths(data);
  if (paths.length > 0) {
    throw new BadRequestError(`${paths.join(', ')}: ${SHARED_RUN_START_FIELD} is set only on platform workflows, by an operator, and cannot be given`);
  }
}

/**
 * Refuse YAML that names a promotion field (`promotionChecks.ts`): only a
 * workflow administrator's promotion sets the tier. YAML that does not parse
 * is left to the draft checks.
 */
export function assertNoPromotionFields(yaml: unknown): void {
  if (typeof yaml !== 'string') return;
  let data: unknown;
  try {
    data = YAML.parse(yaml);
  } catch {
    return;
  }
  const paths = promotionFieldPaths(data);
  if (paths.length > 0) {
    throw new BadRequestError(`${paths.join(', ')}: the trust tier and promotion are set only by a workflow administrator's promotion and cannot be given`);
  }
}

/** The not-found answer every caller without access gets, whether or not the definition exists. */
export const userWorkflowNotFound = (nameSpace: unknown, name: unknown): RecordNotFoundError =>
  new RecordNotFoundError(`Workflow definition ${String(nameSpace)}.${String(name)} not found`, 'WorkflowDefinition');

/** A store error as the API reports it. */
function storeFailure(error: unknown, nameSpace: string, name: string): unknown {
  if (!(error instanceof WorkflowDefinitionStoreError)) return error;
  if (error.code === 'NOT_FOUND') return userWorkflowNotFound(nameSpace, name);
  return new BadRequestError(error.message, { code: error.code, problems: error.errors });
}

const accessView = (access: IWorkflowAccess): IWorkflowAccessView => ({
  visibility: access.visibility === 'shared' ? 'SHARED' : 'PRIVATE',
  clients: [...(access.clients || [])],
  roles: [...(access.roles || [])],
  organizations: [...(access.organizations || [])],
  businessUnits: [...(access.businessUnits || [])],
  teams: [...(access.teams || [])],
  users: [...(access.users || [])],
});

/** The access block of a stored definition, as the access service evaluates it. */
const recordAccess = (record: WorkflowDefinitionRecord): IWorkflowAccess => userWorkflowAccess({
  nameSpace: record.nameSpace,
  name: record.name,
  version: record.version || 'draft',
  origin: 'user',
  ownerId: hex(record.ownerId),
  clientId: hex(record.clientId),
  clientKey: String(record.clientKey || ''),
  access: record.access as any,
});

/** The resource for a stored definition (draft or version). */
export const definitionResource = (record: WorkflowDefinitionRecord): IWorkflowAccessResource => ({
  kind: 'workflow',
  id: `${record.nameSpace}.${record.name}`,
  origin: 'user',
  access: recordAccess(record),
});

/**
 * The secrets a registered workflow declares, with descriptions: from the
 * parsed definition the registry holds, else parsed from its file. A code
 * workflow declares none.
 */
export function registeredWorkflowSecrets(workflow: any): IWorkflowSecretRequirement[] {
  let definition: any = workflow?.props;
  if (!Array.isArray(definition?.secrets) && !definition?.steps && typeof workflow?.location === 'string' && /\.ya?ml$/i.test(workflow.location)) {
    try {
      const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(workflow.location);
      definition = parsed?.success ? parsed.workflow : definition;
    } catch {
      /* unreadable: no declarations known */
    }
  }
  return declaredSecrets(definition);
}

/**
 * Keep the registry entries the scope and owner filters select (the caller
 * may already view every entry given).
 *
 * - `MINE`: user-owned workflows the caller owns.
 * - `SHARED_WITH_ME`: user-owned workflows of other people that are shared
 *   (not private) and that the caller may view.
 * - `PLATFORM`: module and catalog workflows.
 * - `ALL` (or none): everything.
 *
 * `ownerId` keeps the user-owned workflows of that owner. Anyone may give
 * their own id; only a workflow administrator may give another's, and anyone
 * else then gets an empty list.
 */
export function applyWorkflowScope<T extends IRegisteredWorkflowEntry>(
  entries: T[],
  filter: { scope?: string | null; ownerId?: string | null } | null | undefined,
  principal: IWorkflowPrincipal,
): T[] {
  const scope = String(filter?.scope ?? 'ALL').trim().toUpperCase();
  if (!(WORKFLOW_SCOPES as readonly string[]).includes(scope)) {
    throw new BadRequestError(`Unknown workflow scope "${String(filter?.scope)}": use ${WORKFLOW_SCOPES.join(', ')}`);
  }
  const me = hex(principal.userId);
  const ownerFilter = filter?.ownerId ? hex(filter.ownerId) : null;
  if (ownerFilter && ownerFilter !== me && !isWorkflowAdminPrincipal(principal)) return [];

  return entries.filter((entry) => {
    const userOwned = workflowOriginOf(entry) === 'user';
    const owner = hex(entry.ownerId);
    if (ownerFilter && (!userOwned || owner !== ownerFilter)) return false;
    switch (scope) {
      case 'MINE':
        return userOwned && !!me && owner === me;
      case 'SHARED_WITH_ME':
        return userOwned && owner !== me && entry.access?.visibility === 'shared';
      case 'PLATFORM':
        return !userOwned;
      default:
        return true;
    }
  });
}

/** An audit event. Never throws. */
export async function auditDefinitionEvent(
  context: Reactory.Server.IReactoryContext,
  action: keyof typeof DEFINITION_AUDIT_ACTIONS,
  details: { nameSpace: string; name: string; ownerId: string; clientId: string; metadata?: Record<string, unknown> },
): Promise<void> {
  let audit: any = null;
  try {
    audit = context?.getService?.('core.ReactoryAuditService@1.0.0');
  } catch {
    audit = null;
  }
  if (!audit || typeof audit.logAuditEvent !== 'function') return;
  const actorId = (context as any)?.user?._id ? String((context as any).user._id) : null;
  const eventType = action === 'create' ? 'create' : action === 'delete' ? 'delete' : action === 'adminRead' ? 'access' : 'update';
  try {
    await audit.logAuditEvent({
      action: DEFINITION_AUDIT_ACTIONS[action],
      source: DEFINITION_AUDIT_SOURCE,
      actorType: 'user',
      ...(actorId ? { actorId } : {}),
      eventType,
      resourceType: DEFINITION_AUDIT_RESOURCE,
      resourceId: `${details.nameSpace}.${details.name}`,
      user: details.ownerId,
      organizationId: details.clientId,
      success: true,
      metadata: { ownerId: details.ownerId, ...(details.metadata || {}) },
    });
  } catch (error) {
    context?.log?.('Workflow definition change could not be audited', { error, workflow: `${details.nameSpace}.${details.name}` }, 'error');
  }
}

/* ------------------------------------------------------------------------- */
/* Operations                                                                */
/* ------------------------------------------------------------------------- */

interface ILoaded {
  definitions: UserWorkflowDefinitions;
  store: WorkflowDefinitionStore;
  draft: WorkflowDefinitionRecord;
  ref: WorkflowDefinitionRef;
  principal: IWorkflowPrincipal;
  decision: IWorkflowAccessDecision;
}

export class UserWorkflowDefinitionOperations {
  constructor(private readonly deps: IUserDefinitionDependencies) {}

  private get context(): Reactory.Server.IReactoryContext {
    return this.deps.context;
  }

  private principal(): Promise<IWorkflowPrincipal> {
    return this.deps.access().getPrincipal();
  }

  private limitsFor(principal: IWorkflowPrincipal): IDefinitionLimits | null {
    return isWorkflowAdminPrincipal(principal) ? null : readClientDefinitionLimits((this.context as any)?.partner);
  }

  private assertAuthor(principal: IWorkflowPrincipal): void {
    if (!isWorkflowAuthor(principal)) {
      throw new InsufficientPermissions(
        `Creating, saving and publishing workflows needs the ${WORKFLOW_AUTHOR_ROLE} role in this client`,
      );
    }
  }

  private assertSourceSize(yaml: unknown, designer: unknown, limits: IDefinitionLimits | null): void {
    if (!limits) return;
    const bytes = definitionSourceBytes(yaml, designer);
    if (bytes > limits.maxSourceBytes) {
      throw new BadRequestError(
        `The definition's source is ${bytes} bytes (YAML and designer layout); the limit is ${limits.maxSourceBytes}. Nothing was saved.`,
      );
    }
  }

  /**
   * The draft of `nameSpace.name`, when the caller holds `permission` on it.
   * Anything else is the same "not found".
   */
  private async load(nameSpace: string, name: string, permission: WorkflowPermission): Promise<ILoaded> {
    await assertUserWorkflowsEnabled(this.context);
    const ownerId = ownerOfUserNamespace(nameSpace);
    if (!ownerId || !isValidWorkflowName(name)) throw userWorkflowNotFound(nameSpace, name);
    const definitions = await this.deps.definitions();
    const store = definitions.getStore();
    const ref = { ownerId, name };
    let draft: WorkflowDefinitionRecord | null;
    try {
      draft = await store.getDraft(ref);
    } catch (error) {
      throw storeFailure(error, nameSpace, name);
    }
    if (!draft) throw userWorkflowNotFound(nameSpace, name);
    const access = this.deps.access();
    const principal = await access.getPrincipal();
    const resource = definitionResource(draft);
    const decision = await access.explain(permission, resource, principal);
    if (!decision.allowed) {
      await auditAccessRefusal(this.context, { operation: permission === 'edit' || permission === 'manage' ? 'change' : 'read', permission, resource, decision });
      throw userWorkflowNotFound(nameSpace, name);
    }
    return { definitions, store, draft, ref, principal, decision };
  }

  /** The version a publish would get now. */
  private async nextVersion(store: WorkflowDefinitionStore, draft: WorkflowDefinitionRecord): Promise<string> {
    const versions = (await store.listVersions(draft.nameSpace, draft.name))
      .map((record) => record.version)
      .filter(isValidDefinitionVersion);
    const newest = newestDefinitionVersion(versions as string[]);
    return newest ? bumpPatchVersion(newest) : INITIAL_WORKFLOW_VERSION;
  }

  private async check(
    definitions: UserWorkflowDefinitions,
    record: WorkflowDefinitionRecord,
    version: string,
    limits: IDefinitionLimits | null,
    tier: 'restricted' | 'trusted' = 'restricted',
  ): Promise<IDraftCheckResult> {
    return checkWorkflowDraft({
      record,
      version,
      steps: definitions.getStepRegistry(),
      maxSteps: limits ? limits.maxSteps : null,
      tier,
      ...(typeof record.yaml === 'string' && record.yaml.includes('invoke_workflow')
        ? { invokeTargetStartsInSharedRuns: await this.sharedRunTargetLookup() }
        : {}),
    });
  }

  /**
   * Whether a shared run will be allowed to start a literal `invoke_workflow`
   * target, as the caller can know it: a user-owned target is left to the
   * owner check at run time (no warning); a platform target is allowed only
   * when it is marked `startFromSharedRuns` and the caller may view it. A
   * target that is missing, or that the caller may not view, answers false
   * like an unmarked one, so the warning reveals nothing about it.
   */
  private async sharedRunTargetLookup(): Promise<(workflowId: string) => boolean> {
    const registry = await this.deps.registry().catch((): IRegisteredWorkflowEntry[] => []);
    const access = this.deps.access();
    const allowed = new Set<IRegisteredWorkflowEntry>();
    for (const entry of registry) {
      if (!startableFromSharedRuns(entry)) continue;
      if (await access.can('view', workflowAccessResource(entry))) allowed.add(entry);
    }
    return (workflowId: string): boolean => {
      const target = findStartTarget(registry, workflowId);
      if (target) return isUserOwnedWorkflowEntry(target as any) || allowed.has(target);
      return workflowId.startsWith(USER_WORKFLOW_NAMESPACE_PREFIX);
    };
  }

  /** Record that a workflow administrator opened a private definition that is not theirs (D7). */
  private async auditAdminRead(loaded: Pick<ILoaded, 'draft' | 'principal' | 'decision'>, via: string): Promise<void> {
    const { draft, principal, decision } = loaded;
    const ownerId = hex(draft.ownerId);
    if (ownerId === hex(principal.userId)) return;
    if (decision.rule !== 'workflow-admin' && decision.rule !== 'platform-role') return;
    if ((draft.access as any)?.visibility === 'shared') return;
    await auditDefinitionEvent(this.context, 'adminRead', {
      nameSpace: draft.nameSpace, name: draft.name, ownerId, clientId: hex(draft.clientId), metadata: { via, rule: decision.rule },
    });
  }

  /* ----------------------------- presenting ------------------------------ */

  /** What the caller may do to a stored definition. `edit` also needs the author role. */
  private async permissionsOn(record: WorkflowDefinitionRecord, principal: IWorkflowPrincipal): Promise<string[]> {
    const access = this.deps.access();
    const resource = definitionResource(record);
    const allowed: string[] = [];
    for (const permission of PERMISSIONS) {
      if (permission === 'edit' && !isWorkflowAuthor(principal)) continue;
      if (await access.can(permission, resource, principal)) allowed.push(permission.toUpperCase());
    }
    return allowed;
  }

  /** The draft and its versions, as the owner or a workflow administrator sees them. */
  async present(
    definitions: UserWorkflowDefinitions,
    draft: WorkflowDefinitionRecord,
    principal: IWorkflowPrincipal,
    checks?: IDraftCheckResult,
  ): Promise<IUserWorkflowView> {
    const store = definitions.getStore();
    const versions = (await store.listVersions(draft.nameSpace, draft.name))
      .filter((record) => !record.deletedAt && isValidDefinitionVersion(record.version))
      .sort((a, b) => compareDefinitionVersions(String(b.version), String(a.version)));
    const registry = await this.deps.registry().catch((): IRegisteredWorkflowEntry[] => []);

    const versionViews: IUserWorkflowVersionView[] = versions.map((record) => {
      const version = String(record.version);
      const workflowId = `${record.nameSpace}.${record.name}@${version}`;
      const entry = registry.find((candidate) => registeredWorkflowId(candidate) === workflowId);
      const rejection = definitions.getRejection(record.nameSpace, record.name, version);
      let registration: UserWorkflowRegistration = 'NOT_LOADED';
      if (rejection) registration = 'REJECTED';
      else if (entry && isHiddenWorkflow(entry)) registration = 'RETIRED';
      else if (entry) registration = 'REGISTERED';
      return {
        version,
        workflowId,
        status: record.status === 'disabled' ? 'DISABLED' : 'PUBLISHED',
        createdAt: record.createdAt ?? null,
        updatedAt: record.updatedAt ?? null,
        registration,
        problems: rejection ? rejection.problems : [],
        trustTier: versionTierView(record),
        contentHash: record.contentHash ?? null,
        promotion: promotionView(record),
      };
    });

    const published = versions.filter((record) => record.status === 'published');
    const status: UserWorkflowStatus = published.length > 0 ? 'PUBLISHED' : versions.length > 0 ? 'DISABLED' : 'DRAFT';
    const newestPublished = published[0] ?? null;
    const draftChecks = checks ?? await this.check(
      definitions, draft, await this.nextVersion(store, draft), this.limitsFor(principal),
    );

    return {
      id: `${draft.nameSpace}.${draft.name}`,
      nameSpace: draft.nameSpace,
      name: draft.name,
      title: draft.title ?? null,
      description: draft.description ?? null,
      tags: [...(draft.tags || [])],
      ownerId: hex(draft.ownerId),
      clientId: hex(draft.clientId),
      clientKey: String(draft.clientKey),
      origin: 'USER',
      trustTier: 'RESTRICTED',
      status,
      contentHash: draft.contentHash ?? null,
      yaml: typeof draft.yaml === 'string' ? draft.yaml : '',
      designer: typeof draft.designer === 'string' ? draft.designer : null,
      latestVersion: newestPublished ? String(newestPublished.version) : null,
      hasUnpublishedChanges: !newestPublished || newestPublished.contentHash !== draft.contentHash,
      versions: versionViews,
      problems: draftChecks.problems,
      warnings: draftChecks.warnings,
      secrets: (draft.secrets || []).map((secret) => ({
        name: secret.name, description: secret.description ?? null, required: secret.required !== false,
      })),
      access: accessView(recordAccess(draft)),
      myPermissions: await this.permissionsOn(draft, principal),
      createdAt: draft.createdAt ?? null,
      updatedAt: draft.updatedAt ?? null,
      updatedBy: draft.updatedBy ? hex(draft.updatedBy) : null,
    };
  }

  /* ----------------------------- writes ---------------------------------- */

  /** Create a workflow and its draft, owned by the caller in their current client. */
  async create(input: ICreateUserWorkflowInput): Promise<IUserWorkflowView> {
    await assertUserWorkflowsEnabled(this.context);
    assertNoServerSetFields(input);
    assertNoSharedRunStartMark((input as any)?.yaml);
    assertNoPromotionFields((input as any)?.yaml);
    if (!input || typeof input !== 'object') throw new BadRequestError('A workflow needs a name');
    const principal = await this.principal();
    if (!principal.userId) throw new InsufficientPermissions('Sign in to create a workflow');
    if (!principal.clientId || !principal.clientKey) throw new BadRequestError('A workflow needs a current client');
    this.assertAuthor(principal);
    if (!isValidWorkflowName(input.name)) {
      throw new BadRequestError(`Workflow name '${String(input.name)}' is not allowed: use a letter followed by letters, digits, '_' or '-'`);
    }

    const limits = this.limitsFor(principal);
    this.assertSourceSize(input.yaml, input.designer, limits);
    const definitions = await this.deps.definitions();
    const store = definitions.getStore();
    if (limits) {
      const owned = (await store.listByOwner(principal.userId, { status: 'draft' }))
        .filter((record) => hex(record.clientId) === hex(principal.clientId));
      if (owned.length >= limits.maxDefinitionsPerUser) {
        throw new BadRequestError(`You have ${owned.length} workflow(s) in this client; the limit is ${limits.maxDefinitionsPerUser}`);
      }
    }

    const nameSpace = WorkflowDefinitionStore.namespaceFor(principal.userId);
    const yaml = typeof input.yaml === 'string' ? input.yaml : '';
    const checks = await this.check(definitions, {
      nameSpace, name: input.name, yaml, ownerId: principal.userId, clientId: principal.clientId, clientKey: principal.clientKey,
    } as any, INITIAL_WORKFLOW_VERSION, limits);

    let created: WorkflowDefinitionRecord;
    try {
      created = await store.createDraft({
        ownerId: principal.userId,
        clientId: principal.clientId,
        clientKey: principal.clientKey,
        name: input.name,
        yaml,
        designer: input.designer ?? null,
        title: input.title ?? undefined,
        description: input.description ?? null,
        tags: input.tags ?? [],
        secrets: checks.secrets ?? [],
        actorId: principal.userId,
      });
    } catch (error) {
      throw storeFailure(error, nameSpace, input.name);
    }
    await auditDefinitionEvent(this.context, 'create', {
      nameSpace: created.nameSpace, name: created.name, ownerId: hex(created.ownerId), clientId: hex(created.clientId),
    });
    return this.present(definitions, created, principal, checks);
  }

  /** Save the draft. It is stored whatever the checks find; the problems are returned. */
  async saveDraft(nameSpace: string, name: string, changes: ISaveUserWorkflowDraftInput): Promise<IUserWorkflowView> {
    assertNoServerSetFields(changes);
    assertNoSharedRunStartMark((changes as any)?.yaml);
    assertNoPromotionFields((changes as any)?.yaml);
    if (!changes || typeof changes !== 'object') throw new BadRequestError('Nothing to save');
    const loaded = await this.load(nameSpace, name, 'edit');
    const { definitions, store, draft, ref, principal } = loaded;
    this.assertAuthor(principal);

    const limits = this.limitsFor(principal);
    const yaml = changes.yaml !== undefined && changes.yaml !== null ? changes.yaml : draft.yaml;
    const designer = changes.designer !== undefined ? changes.designer : draft.designer;
    this.assertSourceSize(yaml, designer, limits);

    const checks = await this.check(definitions, { ...draft, yaml } as WorkflowDefinitionRecord, await this.nextVersion(store, draft), limits);
    let saved: WorkflowDefinitionRecord;
    try {
      saved = await store.saveDraft(ref, {
        ...(changes.yaml !== undefined && changes.yaml !== null ? { yaml: changes.yaml } : {}),
        ...(changes.designer !== undefined ? { designer: changes.designer } : {}),
        ...(changes.title !== undefined ? { title: changes.title } : {}),
        ...(changes.description !== undefined ? { description: changes.description } : {}),
        ...(changes.tags !== undefined && changes.tags !== null ? { tags: changes.tags } : {}),
        // The declared secrets follow the YAML; a YAML that does not parse keeps the last ones.
        ...(checks.secrets ? { secrets: checks.secrets } : {}),
      }, principal.userId as string);
    } catch (error) {
      throw storeFailure(error, nameSpace, name);
    }
    return this.present(definitions, saved, principal, checks);
  }

  /**
   * Publish the draft as a new version and register it on this server. Refused,
   * writing nothing, while the draft has problems.
   */
  async publish(nameSpace: string, name: string, options: { version?: string | null } = {}): Promise<IPublishUserWorkflowResult> {
    const loaded = await this.load(nameSpace, name, 'edit');
    const { definitions, store, draft, ref, principal } = loaded;
    this.assertAuthor(principal);

    if (options.version && !isValidDefinitionVersion(options.version)) {
      throw new BadRequestError(`Version '${String(options.version)}' is not MAJOR.MINOR.PATCH`);
    }
    const limits = this.limitsFor(principal);
    const version = options.version || await this.nextVersion(store, draft);
    const checks = await this.check(definitions, draft, version, limits);
    if (limits && definitionSourceBytes(draft.yaml, draft.designer) > limits.maxSourceBytes) {
      checks.problems.push({
        code: 'USER_WORKFLOW_SOURCE_TOO_LARGE',
        message: `The definition's source is larger than the limit of ${limits.maxSourceBytes} bytes`,
      });
      checks.ok = false;
    }
    if (!checks.ok) {
      return {
        published: false,
        created: false,
        version: null,
        workflowId: null,
        registered: false,
        problems: checks.problems,
        warnings: checks.warnings,
        removedVersions: [],
        definition: await this.present(definitions, draft, principal, checks),
      };
    }

    let result;
    try {
      result = await store.publish(ref, {
        ...(options.version ? { version: options.version } : {}),
        actorId: principal.userId as string,
      });
    } catch (error) {
      throw storeFailure(error, nameSpace, name);
    }
    const record = result.definition;
    const registration = await definitions.registerPublished(record);

    const removedVersions = limits ? await this.removeOldVersions(store, ref, draft, limits, principal) : [];
    if (removedVersions.length > 0) await definitions.refreshWorkflow(draft.nameSpace, draft.name);

    if (result.created) {
      await auditDefinitionEvent(this.context, 'publish', {
        nameSpace: record.nameSpace,
        name: record.name,
        ownerId: hex(record.ownerId),
        clientId: hex(record.clientId),
        metadata: { version: record.version, registered: registration.change !== 'rejected', removedVersions },
      });
    }
    const current = (await store.getDraft(ref)) || draft;
    return {
      published: true,
      created: result.created,
      version: String(record.version),
      workflowId: `${record.nameSpace}.${record.name}@${record.version}`,
      registered: registration.change !== 'rejected',
      problems: registration.problems || [],
      warnings: [...checks.warnings, ...(result.warnings || []).map((warning) => ({ code: warning.code, message: warning.message, ...(warning.path ? { path: warning.path } : {}) }))],
      removedVersions,
      definition: await this.present(definitions, current, principal),
    };
  }

  /** Delete the oldest versions beyond the version limit. Returns the versions deleted. */
  private async removeOldVersions(
    store: WorkflowDefinitionStore,
    ref: WorkflowDefinitionRef,
    draft: WorkflowDefinitionRecord,
    limits: IDefinitionLimits,
    principal: IWorkflowPrincipal,
  ): Promise<string[]> {
    const kept = (await store.listVersions(draft.nameSpace, draft.name))
      .filter((record) => !record.deletedAt && isValidDefinitionVersion(record.version))
      .map((record) => String(record.version))
      .sort((a, b) => compareDefinitionVersions(b, a));
    const excess = kept.slice(limits.maxVersionsPerWorkflow);
    const removed: string[] = [];
    for (const version of excess) {
      if (await store.softDeleteVersion(ref, version, principal.userId as string)) removed.push(version);
    }
    return removed;
  }

  /** Disable one version, or every version. */
  async disable(nameSpace: string, name: string, version?: string | null): Promise<IUserWorkflowView> {
    return this.setStatus('disable', nameSpace, name, version);
  }

  /** Enable one version, or every version. */
  async enable(nameSpace: string, name: string, version?: string | null): Promise<IUserWorkflowView> {
    return this.setStatus('enable', nameSpace, name, version);
  }

  private async setStatus(
    action: 'disable' | 'enable',
    nameSpace: string,
    name: string,
    version?: string | null,
  ): Promise<IUserWorkflowView> {
    const { definitions, store, draft, ref, principal } = await this.load(nameSpace, name, 'manage');
    let changed: number;
    try {
      const options = { ...(version ? { version } : {}), actorId: principal.userId as string };
      changed = action === 'disable' ? await store.disable(ref, options) : await store.enable(ref, options);
    } catch (error) {
      throw storeFailure(error, nameSpace, name);
    }
    await definitions.refreshWorkflow(draft.nameSpace, draft.name);
    await auditDefinitionEvent(this.context, action, {
      nameSpace: draft.nameSpace, name: draft.name, ownerId: hex(draft.ownerId), clientId: hex(draft.clientId),
      metadata: { version: version || null, changed },
    });
    return this.present(definitions, (await store.getDraft(ref)) || draft, principal);
  }

  /** Delete a workflow: its draft and every version. Runs in flight finish. */
  async remove(nameSpace: string, name: string): Promise<{ success: boolean; message: string }> {
    const { definitions, store, draft, ref, principal } = await this.load(nameSpace, name, 'manage');
    try {
      await store.softDelete(ref, principal.userId as string);
    } catch (error) {
      throw storeFailure(error, nameSpace, name);
    }
    await definitions.refreshWorkflow(draft.nameSpace, draft.name);
    await auditDefinitionEvent(this.context, 'delete', {
      nameSpace: draft.nameSpace, name: draft.name, ownerId: hex(draft.ownerId), clientId: hex(draft.clientId),
    });
    return { success: true, message: `Workflow ${draft.nameSpace}.${draft.name} deleted` };
  }

  /** Set who the workflow is shared with. Applies to every version at once; no new version. */
  async setAccess(nameSpace: string, name: string, input: IWorkflowSharingInput): Promise<IUserWorkflowView> {
    const { definitions, store, draft, ref, principal } = await this.load(nameSpace, name, 'manage');
    const partner: any = (this.context as any)?.partner;
    const clientKey = String(draft.clientKey);
    const roles = partner && String(partner.key) === clientKey && Array.isArray(partner.applicationRoles)
      ? partner.applicationRoles.map(String)
      : [];
    const sharing = await checkWorkflowSharing(input, {
      client: { id: hex(draft.clientId), key: clientKey, roles },
      principal,
      isWorkflowAdmin: isWorkflowAdminPrincipal(principal),
    });
    const before = accessView(recordAccess(draft));
    let updated: WorkflowDefinitionRecord;
    try {
      updated = await store.setAccess(ref, sharing, principal.userId as string);
    } catch (error) {
      throw storeFailure(error, nameSpace, name);
    }
    await definitions.refreshWorkflow(draft.nameSpace, draft.name);
    await auditDefinitionEvent(this.context, 'share', {
      nameSpace: draft.nameSpace, name: draft.name, ownerId: hex(draft.ownerId), clientId: hex(draft.clientId),
      metadata: { before, after: accessView(recordAccess(updated)) },
    });
    return this.present(definitions, updated, principal);
  }

  /* ----------------------------- promotion (WP-34) ----------------------- */

  /** What `userPromotion.ts` needs from these operations. */
  private promotionHost(): IPromotionHost<IUserWorkflowView> {
    return {
      context: this.context,
      registry: () => this.deps.registry(),
      check: (definitions, record, version, limits, tier) => this.check(definitions, record, version, limits, tier),
      nextVersion: (store, draft) => this.nextVersion(store, draft),
      removeOldVersions: (store, ref, draft, limits, principal) => this.removeOldVersions(store, ref, draft, limits, principal),
      present: (definitions, draft, principal) => this.present(definitions, draft, principal),
      audit: (action, draft, metadata) => auditDefinitionEvent(this.context, action, {
        nameSpace: draft.nameSpace, name: draft.name, ownerId: hex(draft.ownerId), clientId: hex(draft.clientId), metadata,
      }),
      sharing: (draft) => accessView(recordAccess(draft)),
      storeFailure,
    };
  }

  /**
   * Promote reviewed content to the trusted tier: a workflow administrator of
   * the workflow's client only. Anyone who may not manage the workflow gets
   * the usual "not found".
   */
  async promote(nameSpace: string, name: string, input: IPromoteUserWorkflowInput): Promise<IPromoteUserWorkflowResult<IUserWorkflowView>> {
    return promoteUserWorkflow(this.promotionHost(), await this.loadForPromotion(nameSpace, name), input);
  }

  /** Withdraw the promotion of one version, which disables it for good. Workflow administrators of its client only. */
  async withdrawPromotion(nameSpace: string, name: string, version: string, reason: string): Promise<IUserWorkflowView> {
    return withdrawUserWorkflowPromotion(this.promotionHost(), await this.loadForPromotion(nameSpace, name), version, reason);
  }

  /**
   * The definition, for a caller who may promote it. Who may is decided here
   * and only here (`assertMayPromoteDefinition`); anyone who may not manage
   * the definition gets the usual "not found" first.
   */
  private async loadForPromotion(nameSpace: string, name: string): Promise<ILoaded> {
    const loaded = await this.load(nameSpace, name, 'manage');
    assertMayPromoteDefinition(loaded.principal, loaded.draft);
    return loaded;
  }

  /* ----------------------------- reads ----------------------------------- */

  /** One workflow, in every state, for its owner or a workflow administrator of its client. */
  async get(nameSpace: string, name: string): Promise<IUserWorkflowView> {
    const loaded = await this.load(nameSpace, name, 'edit');
    await this.auditAdminRead(loaded, 'userWorkflow');
    return this.present(loaded.definitions, loaded.draft, loaded.principal);
  }

  /**
   * The caller's own workflows in their current client, in every state.
   * A workflow administrator may list another owner's (`ownerId`) or every
   * owner's (`allOwners`) in the client; anyone else asking for that gets an
   * empty list.
   */
  async list(
    filter: IUserWorkflowListFilter = {},
    pagination: { page?: number; limit?: number } = {},
  ): Promise<{ definitions: IUserWorkflowView[]; pagination: { page: number; pages: number; limit: number; total: number } }> {
    const page = Math.max(1, Math.floor(Number(pagination?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(pagination?.limit) || 10)));
    const empty = { definitions: [] as IUserWorkflowView[], pagination: { page, pages: 0, limit, total: 0 } };

    await assertUserWorkflowsEnabled(this.context);
    const principal = await this.principal();
    if (!principal.userId || !principal.clientId) return empty;
    const isAdmin = isWorkflowAdminPrincipal(principal);
    const ownerId = filter?.ownerId ? hex(filter.ownerId) : hex(principal.userId);
    if ((filter?.allOwners || ownerId !== hex(principal.userId)) && !isAdmin) return empty;

    const definitions = await this.deps.definitions();
    const store = definitions.getStore();
    let drafts: WorkflowDefinitionRecord[];
    if (filter?.allOwners) {
      drafts = await store.listByClient(principal.clientId, { status: 'draft', limit: 500 });
    } else {
      if (!/^[0-9a-f]{24}$/.test(ownerId)) return empty;
      drafts = (await store.listByOwner(ownerId, { status: 'draft' }))
        .filter((record) => hex(record.clientId) === hex(principal.clientId));
    }

    const access = this.deps.access();
    const readable = await access.filter('edit', drafts, (record) => definitionResource(record), principal);

    const search = String(filter?.searchString ?? '').trim().toLowerCase();
    const matching = readable.filter((record) => !search
      || record.name.toLowerCase().includes(search)
      || String(record.title ?? '').toLowerCase().includes(search)
      || (record.tags || []).some((tag) => tag.toLowerCase().includes(search)));

    let views: IUserWorkflowView[] = [];
    for (const record of matching) views.push(await this.present(definitions, record, principal));
    const status = filter?.status ? String(filter.status).toUpperCase() : null;
    if (status) views = views.filter((view) => view.status === status);

    const total = views.length;
    const slice = views.slice((page - 1) * limit, page * limit);
    for (const view of slice) {
      const record = matching.find((candidate) => candidate.nameSpace === view.nameSpace && candidate.name === view.name);
      if (record) {
        const decision = await access.explain('edit', definitionResource(record), principal);
        await this.auditAdminRead({ draft: record, principal, decision }, 'userWorkflows');
      }
    }
    return { definitions: slice, pagination: { page, pages: Math.ceil(total / limit), limit, total } };
  }

  /* ----------------------------- registry entries ------------------------ */

  /** What the caller may do to a registry entry, as GraphQL enum values. */
  async registeredPermissions(entry: IRegisteredWorkflowEntry): Promise<string[]> {
    if (!entry || isHiddenWorkflow(entry)) return [];
    const access = this.deps.access();
    const principal = await access.getPrincipal();
    const resource = workflowAccessResource(entry);
    const allowed: string[] = [];
    for (const permission of PERMISSIONS) {
      if (permission === 'edit' && workflowOriginOf(entry) === 'user' && !isWorkflowAuthor(principal)) continue;
      if (await access.can(permission, resource, principal)) allowed.push(permission.toUpperCase());
    }
    return allowed;
  }

  /**
   * The sharing settings of a registry entry, when the caller may manage it;
   * otherwise null. A platform workflow with no access settings has none.
   */
  async registeredAccess(entry: IRegisteredWorkflowEntry): Promise<IWorkflowAccessView | null> {
    if (!entry || isHiddenWorkflow(entry)) return null;
    const resource = workflowAccessResource(entry);
    if (!resource.access) return null;
    if (!(await this.deps.access().can('manage', resource))) return null;
    return accessView(resource.access);
  }

  /**
   * D7 for the published source: a workflow administrator reading the source
   * of a private user-owned workflow that is not theirs is recorded.
   */
  async auditRegisteredSourceRead(entry: IRegisteredWorkflowEntry): Promise<void> {
    if (!entry || workflowOriginOf(entry) !== 'user') return;
    const access = this.deps.access();
    const principal = await access.getPrincipal();
    const decision = await access.explain('view', workflowAccessResource(entry), principal);
    if (!decision.allowed) return;
    await this.auditAdminRead({
      draft: {
        nameSpace: entry.nameSpace,
        name: entry.name,
        ownerId: entry.ownerId,
        clientId: entry.clientId,
        access: entry.access,
      } as any,
      principal,
      decision,
    }, 'workflowYamlDefinition');
  }
}
