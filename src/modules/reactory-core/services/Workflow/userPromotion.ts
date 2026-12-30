/**
 * Promotion of a user-owned workflow to the trusted tier (WP-34, decision D2).
 *
 * `UserWorkflowDefinitionOperations` (`userDefinitions.ts`) loads the
 * definition, with the same "not found" for anyone who may not manage it,
 * and calls this file.
 *
 * **Who.** A workflow administrator of the definition's client: ADMIN or
 * WORKFLOW_ADMIN in that client, or a platform role, by the access service's
 * own rules (`isWorkflowAdminPrincipal`), acting from that client. These are
 * the people who may already save a platform definition, which runs trusted.
 * An administrator of another client never sees the definition; the owner's
 * `WORKFLOW_AUTHOR` role gives nothing here. An administrator may promote a
 * definition they own; the audit event says so (`selfPromotion`).
 *
 * **What.** Exact content: the call names the content by the `contentHash`
 * the administrator read, and is refused when neither the draft nor a
 * published version holds it any longer. The content is checked as trusted:
 * the findings a promotion lifts are dropped and every other one still stops
 * it (`workflow/definitions/promotionChecks.ts`). It is then written as a new
 * published version, marked trusted with who promoted it, when and the hash
 * (`WorkflowDefinitionStore.promote`), and registered on this server; other
 * servers register it, with its tier, on their next sync.
 *
 * **What stays.** The definition stays user-owned: namespace, owner, sharing,
 * the shared-run rules (decision D10), schedule pinning and the version limit
 * all apply as before. Sharing changes do not reset a promotion; the audit
 * event records the sharing settings at the time. Anything the owner
 * publishes afterwards is restricted until it is promoted again.
 *
 * **Withdrawing.** Disables the promoted version through the store's status,
 * as disabling does, and marks the promotion withdrawn, so neither the owner
 * nor anyone else can enable that version again. Runs in flight finish.
 */
import type Reactory from '@reactorynet/reactory-core';
import { BadRequestError, InsufficientPermissions } from '@reactory/server-core/exceptions';
import type { IWorkflowPrincipal } from '@reactory/server-modules/reactory-core/workflow/access/types';
import type { UserWorkflowDefinitions } from '@reactory/server-modules/reactory-core/workflow/definitions/UserWorkflowDefinitions';
import {
  WorkflowDefinitionStoreError,
  type WorkflowDefinitionRecord,
  type WorkflowDefinitionRef,
  type WorkflowDefinitionStore,
} from '@reactory/server-modules/reactory-core/workflow/definitions/WorkflowDefinitionStore';
import type { IDraftCheckResult } from '@reactory/server-modules/reactory-core/workflow/definitions/draftChecks';
import {
  definitionSourceBytes,
  readClientDefinitionLimits,
  type IDefinitionLimits,
} from '@reactory/server-modules/reactory-core/workflow/definitions/definitionLimits';
import {
  PROMOTION_TEXT_LIMIT,
  isContentHash,
  storedVersionTier,
} from '@reactory/server-modules/reactory-core/workflow/definitions/promotion';
import { PROMOTION_FINDING_CODES } from '@reactory/server-modules/reactory-core/workflow/definitions/promotionChecks';
import type { IUserWorkflowProblem } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowValidation';
import { workflowBuildTier } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowEntry';
import { isWorkflowAdminPrincipal } from '@reactory/server-modules/reactory-core/workflow/Scheduler/scheduleOwner';
import { registeredWorkflowId, type IRegisteredWorkflowEntry } from './workflowAccess';

const hex = (value: unknown): string => (value === undefined || value === null ? '' : String(value).toLowerCase());

/** A version's promotion as the API returns it. */
export interface IUserWorkflowPromotionView {
  version: string;
  contentHash: string;
  promotedById: string;
  promotedAt: Date | null;
  sourceVersion: string | null;
  note: string | null;
  selfPromotion: boolean;
  withdrawnAt: Date | null;
  withdrawnById: string | null;
  withdrawalReason: string | null;
  /** Whether the version is built trusted: the record is complete and matches its content. */
  holds: boolean;
}

export interface IPromoteUserWorkflowInput {
  contentHash: string;
  note?: string | null;
}

export interface IPromoteUserWorkflowResult<TView = unknown> {
  /** False when problems stopped the promotion; nothing was written. */
  promoted: boolean;
  version: string | null;
  workflowId: string | null;
  /** Where the content was read from: a version, or null for the draft. */
  sourceVersion: string | null;
  /** Whether the server that answered registered the new version. */
  registered: boolean;
  /** The tier this server built the new version with. */
  trustTier: 'TRUSTED' | 'RESTRICTED' | null;
  problems: IUserWorkflowProblem[];
  warnings: IUserWorkflowProblem[];
  /** Oldest versions deleted to stay within the client's version limit. */
  removedVersions: string[];
  definition: TView;
}

/** What the definition operations lend this file. */
export interface IPromotionHost<TView> {
  context: Reactory.Server.IReactoryContext;
  registry: () => Promise<IRegisteredWorkflowEntry[]>;
  check: (
    definitions: UserWorkflowDefinitions,
    record: WorkflowDefinitionRecord,
    version: string,
    limits: IDefinitionLimits | null,
    tier: 'restricted' | 'trusted',
  ) => Promise<IDraftCheckResult>;
  nextVersion: (store: WorkflowDefinitionStore, draft: WorkflowDefinitionRecord) => Promise<string>;
  removeOldVersions: (
    store: WorkflowDefinitionStore,
    ref: WorkflowDefinitionRef,
    draft: WorkflowDefinitionRecord,
    limits: IDefinitionLimits,
    principal: IWorkflowPrincipal,
  ) => Promise<string[]>;
  present: (definitions: UserWorkflowDefinitions, draft: WorkflowDefinitionRecord, principal: IWorkflowPrincipal) => Promise<TView>;
  audit: (action: 'promote' | 'withdrawPromotion', draft: WorkflowDefinitionRecord, metadata: Record<string, unknown>) => Promise<void>;
  sharing: (draft: WorkflowDefinitionRecord) => unknown;
  storeFailure: (error: unknown, nameSpace: string, name: string) => unknown;
}

/** A definition loaded for promotion: the caller has passed `assertMayPromoteDefinition`. */
export interface ILoadedDefinition {
  definitions: UserWorkflowDefinitions;
  store: WorkflowDefinitionStore;
  draft: WorkflowDefinitionRecord;
  ref: WorkflowDefinitionRef;
  principal: IWorkflowPrincipal;
}

/**
 * Whether the principal may promote, or withdraw a promotion of, this
 * definition: the one rule, called from one place (`assertMayPromoteDefinition`,
 * which `UserWorkflowDefinitionOperations.loadForPromotion` calls before
 * either operation).
 */
export function mayPromoteDefinition(
  principal: IWorkflowPrincipal | null | undefined,
  definition: Pick<WorkflowDefinitionRecord, 'clientId'>,
): boolean {
  if (!principal?.userId || !principal.clientId) return false;
  if (hex(principal.clientId) !== hex(definition.clientId)) return false;
  return isWorkflowAdminPrincipal(principal);
}

/**
 * Refuse anyone but a workflow administrator of the definition's client. The
 * caller already showed they may manage the definition, so the refusal
 * reveals nothing they could not see.
 */
export function assertMayPromoteDefinition(principal: IWorkflowPrincipal, definition: WorkflowDefinitionRecord): void {
  if (!mayPromoteDefinition(principal, definition)) {
    throw new InsufficientPermissions(
      'Only a workflow administrator of the workflow\'s client may promote a workflow or withdraw a promotion',
    );
  }
}

/** A stored version's promotion, for the API; null when it has none. */
export function promotionView(record: WorkflowDefinitionRecord): IUserWorkflowPromotionView | null {
  const promotion: any = (record as any)?.promotion;
  if (!promotion || typeof promotion !== 'object') return null;
  return {
    version: String(promotion.version ?? ''),
    contentHash: String(promotion.contentHash ?? ''),
    promotedById: hex(promotion.promotedBy),
    promotedAt: promotion.promotedAt ? new Date(promotion.promotedAt) : null,
    sourceVersion: promotion.sourceVersion ?? null,
    note: promotion.note ?? null,
    selfPromotion: promotion.selfPromotion === true,
    withdrawnAt: promotion.withdrawnAt ? new Date(promotion.withdrawnAt) : null,
    withdrawnById: promotion.withdrawnBy ? hex(promotion.withdrawnBy) : null,
    withdrawalReason: promotion.withdrawalReason ?? null,
    holds: storedVersionTier(record) === 'trusted',
  };
}

/** The tier a stored version is built with, as a GraphQL enum value. */
export const versionTierView = (record: WorkflowDefinitionRecord): 'TRUSTED' | 'RESTRICTED' =>
  (storedVersionTier(record) === 'trusted' ? 'TRUSTED' : 'RESTRICTED');

/** The source a promotion would read: the draft, else the newest published version holding the hash. */
async function findPromotionSource(
  store: WorkflowDefinitionStore,
  draft: WorkflowDefinitionRecord,
  contentHash: string,
): Promise<WorkflowDefinitionRecord | null> {
  if (draft.contentHash === contentHash) return draft;
  const versions = (await store.listVersions(draft.nameSpace, draft.name))
    .filter((record) => record.status === 'published' && !record.deletedAt && record.contentHash === contentHash);
  return versions.length > 0 ? versions[versions.length - 1] : null;
}

/** Promote reviewed content. See the file header. */
export async function promoteUserWorkflow<TView>(
  host: IPromotionHost<TView>,
  loaded: ILoadedDefinition,
  input: IPromoteUserWorkflowInput,
): Promise<IPromoteUserWorkflowResult<TView>> {
  const { definitions, store, draft, ref, principal } = loaded;

  const contentHash = typeof input?.contentHash === 'string' ? input.contentHash.trim().toLowerCase() : '';
  if (!isContentHash(contentHash)) {
    throw new BadRequestError('contentHash must be the content hash of the draft or version you reviewed');
  }
  const note = typeof input?.note === 'string' ? input.note.trim() : '';
  if (note.length > PROMOTION_TEXT_LIMIT) throw new BadRequestError(`The note is longer than ${PROMOTION_TEXT_LIMIT} characters`);

  const source = await findPromotionSource(store, draft, contentHash);
  if (!source) {
    throw new BadRequestError(
      'Neither the draft nor a published version holds the content you reviewed any more. Read it again before promoting it.',
      { code: 'PROMOTION_CONTENT_CHANGED' },
    );
  }

  // The owner's limits stay. An administrator promoting their own workflow is
  // held to what binds their own publishes: nothing.
  const selfPromotion = hex(principal.userId) === hex(draft.ownerId);
  const limits = selfPromotion ? null : readClientDefinitionLimits((host.context as any)?.partner);
  const version = await host.nextVersion(store, draft);
  const checks = await host.check(definitions, { ...draft, yaml: source.yaml } as WorkflowDefinitionRecord, version, limits, 'trusted');
  if (limits && definitionSourceBytes(source.yaml, source.designer) > limits.maxSourceBytes) {
    checks.problems.push({
      code: PROMOTION_FINDING_CODES.SOURCE_TOO_LARGE,
      message: `The definition's source is larger than the limit of ${limits.maxSourceBytes} bytes`,
    });
    checks.ok = false;
  }
  const empty: Omit<IPromoteUserWorkflowResult<TView>, 'promoted' | 'problems' | 'warnings' | 'definition'> = {
    version: null, workflowId: null, sourceVersion: null, registered: false, trustTier: null, removedVersions: [],
  };
  if (!checks.ok) {
    return {
      promoted: false, ...empty, problems: checks.problems, warnings: checks.warnings,
      definition: await host.present(definitions, draft, principal),
    };
  }

  let result;
  try {
    result = await store.promote(ref, { contentHash, actorId: principal.userId as string, note: note || null, version });
  } catch (error) {
    if (error instanceof WorkflowDefinitionStoreError && error.code === 'PROMOTION_CONTENT_CHANGED') {
      throw new BadRequestError(
        'Neither the draft nor a published version holds the content you reviewed any more. Read it again before promoting it.',
        { code: error.code },
      );
    }
    throw host.storeFailure(error, draft.nameSpace, draft.name);
  }
  const record = result.definition;
  const registration = await definitions.registerPublished(record);
  const removedVersions = limits ? await host.removeOldVersions(store, ref, draft, limits, principal) : [];
  if (removedVersions.length > 0) await definitions.refreshWorkflow(draft.nameSpace, draft.name);

  const workflowId = `${record.nameSpace}.${record.name}@${record.version}`;
  const entry = (await host.registry().catch((): IRegisteredWorkflowEntry[] => []))
    .find((candidate) => registeredWorkflowId(candidate) === workflowId);
  const builtTier = entry ? workflowBuildTier(entry as any) : null;

  await host.audit('promote', draft, {
    version: record.version,
    contentHash,
    sourceVersion: result.sourceVersion,
    note: note || null,
    promotedBy: hex(principal.userId),
    selfPromotion,
    sharing: host.sharing(draft),
    registered: registration.change !== 'rejected',
    removedVersions,
  });

  const current = (await store.getDraft(ref)) || draft;
  return {
    promoted: true,
    version: String(record.version),
    workflowId,
    sourceVersion: result.sourceVersion,
    registered: registration.change !== 'rejected',
    trustTier: builtTier === 'trusted' ? 'TRUSTED' : builtTier === 'restricted' ? 'RESTRICTED' : null,
    problems: registration.problems || [],
    warnings: [
      ...checks.warnings,
      ...(result.warnings || []).map((warning) => ({ code: warning.code, message: warning.message, ...(warning.path ? { path: warning.path } : {}) })),
    ],
    removedVersions,
    definition: await host.present(definitions, current, principal),
  };
}

/** Withdraw the promotion of one version. See the file header. */
export async function withdrawUserWorkflowPromotion<TView>(
  host: IPromotionHost<TView>,
  loaded: ILoadedDefinition,
  version: string,
  reason: string,
): Promise<TView> {
  const { definitions, store, draft, ref, principal } = loaded;
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new BadRequestError('A withdrawal needs a reason');
  if (text.length > PROMOTION_TEXT_LIMIT) throw new BadRequestError(`The reason is longer than ${PROMOTION_TEXT_LIMIT} characters`);

  let updated: WorkflowDefinitionRecord;
  try {
    updated = await store.withdrawPromotion(ref, version, { actorId: principal.userId as string, reason: text });
  } catch (error) {
    throw host.storeFailure(error, draft.nameSpace, draft.name);
  }
  await definitions.refreshWorkflow(draft.nameSpace, draft.name);
  const promotion: any = (updated as any).promotion || {};
  await host.audit('withdrawPromotion', draft, {
    version: updated.version,
    contentHash: promotion.contentHash ?? null,
    reason: text,
    promotedBy: hex(promotion.promotedBy),
    withdrawnBy: hex(principal.userId),
  });
  return host.present(definitions, (await store.getDraft(ref)) || draft, principal);
}
