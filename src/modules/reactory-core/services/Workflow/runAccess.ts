/**
 * Access to workflow runs (instances) and their history.
 *
 * A run is visible to, and controllable by:
 * - the user who started it (its initiator);
 * - workflow administrators (ADMIN, WORKFLOW_ADMIN) and operators
 *   (WORKFLOW_OPERATOR) of the client it belongs to;
 * - holders of a platform role (SYSADMIN, SYSTEM on the user record).
 *
 * The decision is `core.WorkflowAccessService`'s instance rule; this file only
 * describes a run as the resource that rule evaluates, and turns the caller into
 * the scope a list query needs (`IInstanceListScope`).
 *
 * Who started a run and which client it belongs to come from the identity
 * stamped at start (`data.__identity`, see `WorkflowRunner/runStamp.ts`):
 * - initiator: `userId`. A run started before user ids were stamped carries
 *   only `userEmail`; it counts as the caller's when that email is the
 *   caller's. A run with neither has no initiator: only administrators and
 *   operators see it.
 * - client: `partnerKey`, else the engine `tenantId` unless it is the engine's
 *   `default` tenant. A run with no client is open to administrators and
 *   operators of whichever client they act in (the access service's rule for
 *   records without a client).
 */
import type Reactory from '@reactorynet/reactory-core';
import {
  holdsAnyClientRole,
  isCurrentClient,
  isPlatformPrincipal,
  WORKFLOW_ADMIN_ROLES,
  WORKFLOW_OPERATOR_ROLES,
} from '@reactory/server-modules/reactory-core/workflow/access/policy';
import type {
  IWorkflowInstanceAccessResource,
  IWorkflowPrincipal,
  WorkflowPermission,
} from '@reactory/server-modules/reactory-core/workflow/access/types';
import type { WorkflowAccessService } from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import type { IInstanceListScope } from '@reactory/server-modules/reactory-core/workflow/LifecycleManager/instanceScope';
import type { IPaginatedWorkflowHistory } from '@reactory/server-modules/reactory-core/workflow/LifecycleManager/LifecycleManager';

/** The engine's tenant for runs started without one. It names no client. */
export const ENGINE_DEFAULT_TENANT = 'default';

/** Reading a run, its history, errors and log. */
export const RUN_READ: WorkflowPermission = 'view';

/** Pausing, resuming, cancelling or signalling a run. */
export const RUN_CONTROL: WorkflowPermission = 'manage';

/** Who is asking: the access principal and the email on their user record. */
export interface IRunCaller {
  principal: IWorkflowPrincipal;
  email: string | null;
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

const sameEmail = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The identity stamped on a run, from a history item or engine instance
 * (`data.__identity`) or an in-memory lifecycle instance (`metadata.__identity`).
 */
export function runIdentityOf(run: any): { userId: string | null; userEmail: string | null; partnerKey: string | null } | null {
  const identity = run?.data?.__identity ?? run?.metadata?.__identity;
  if (!identity || typeof identity !== 'object') return null;
  return {
    userId: text(identity.userId),
    userEmail: text(identity.userEmail),
    partnerKey: text(identity.partnerKey),
  };
}

/** The client key a run belongs to, or null when it names none. */
export function runClientKey(run: any): string | null {
  const fromIdentity = runIdentityOf(run)?.partnerKey;
  if (fromIdentity) return fromIdentity;
  const tenant = text(run?.tenantId);
  return tenant && tenant !== ENGINE_DEFAULT_TENANT ? tenant : null;
}

/** A run, described as the access service's instance resource, for this caller. */
export function runAccessResource(run: any, caller: IRunCaller): IWorkflowInstanceAccessResource {
  const identity = runIdentityOf(run);
  let initiatorId = identity?.userId ?? null;
  if (!initiatorId && identity?.userEmail && caller.email && caller.principal.userId
    && sameEmail(identity.userEmail, caller.email)) {
    initiatorId = caller.principal.userId;
  }
  const id = text(run?.id ?? run?._id);
  return {
    kind: 'instance',
    ...(id ? { id } : {}),
    initiatorId,
    clientId: runClientKey(run),
  };
}

/**
 * Whether the caller sees every run of their client: a platform role, or
 * workflow administrator or operator of the client they act in.
 */
export function seesAllClientRuns(principal: IWorkflowPrincipal): boolean {
  return isPlatformPrincipal(principal)
    || holdsAnyClientRole(principal, [...WORKFLOW_ADMIN_ROLES, ...WORKFLOW_OPERATOR_ROLES]);
}

/**
 * The list scope for a caller: their client, and their own runs only unless
 * they see every run of it. Null when the caller acts in no client or is not
 * signed in: such a caller is listed nothing.
 */
export function runListScope(caller: IRunCaller): IInstanceListScope | null {
  const tenantId = caller.principal.clientKey;
  if (!tenantId || !caller.principal.userId) return null;
  if (seesAllClientRuns(caller.principal)) return { tenantId };
  return { tenantId, initiator: { userId: caller.principal.userId, email: caller.email } };
}

/** The error for a run that does not exist or that the caller may not see: the same text for both. */
export function runNotFound(instanceId: string): Error {
  return new Error(`Workflow instance not found: ${instanceId}`);
}

/** An empty page of history, for a caller who may be listed nothing. */
export function emptyHistoryPage(pagination?: { page?: number; limit?: number }): IPaginatedWorkflowHistory {
  const page = pagination?.page ?? 1;
  const limit = pagination?.limit ?? 10;
  return {
    instances: [],
    pagination: { page, limit, total: 0, pages: 0, hasNext: false, hasPrev: page > 1 },
  };
}

/**
 * A run by id: the lifecycle manager's in-memory instance, else the persisted
 * one. Null when neither exists (or there is no persistence).
 */
export async function loadRun(lifecycleManager: any, instanceId: string): Promise<any | null> {
  if (!lifecycleManager || !instanceId) return null;
  const inMemory = typeof lifecycleManager.getWorkflowInstance === 'function'
    ? lifecycleManager.getWorkflowInstance(instanceId)
    : null;
  if (inMemory) return inMemory;
  return typeof lifecycleManager.getWorkflowHistoryById === 'function'
    ? (await lifecycleManager.getWorkflowHistoryById(instanceId)) ?? null
    : null;
}

/**
 * Runs and run history for the current context. Built on the access service
 * the workflow service already holds, so the principal is resolved once per
 * request.
 */
export class WorkflowRunAccess {
  constructor(
    private readonly access: WorkflowAccessService,
    private readonly context: Reactory.Server.IReactoryContext,
  ) {}

  async caller(): Promise<IRunCaller> {
    const principal = await this.access.getPrincipal();
    return { principal, email: text((this.context?.user as any)?.email) };
  }

  /** Whether the caller may `permission` the run. A missing run is never permitted. */
  async can(permission: WorkflowPermission, run: any): Promise<boolean> {
    if (!run) return false;
    const caller = await this.caller();
    return this.access.can(permission, runAccessResource(run, caller), caller.principal);
  }

  /** The runs the caller may `permission`, in their original order. */
  async filter<T>(permission: WorkflowPermission, runs: T[]): Promise<T[]> {
    if (!Array.isArray(runs) || runs.length === 0) return [];
    const caller = await this.caller();
    return this.access.filter(permission, runs, (run) => runAccessResource(run, caller), caller.principal);
  }

  /**
   * Throws the not-found error unless the caller may control the run. A run
   * that cannot be loaded (no persistence, or not there) can be controlled only
   * by those who see every run of their client; the runner then fails for an id
   * that does not exist, as before.
   */
  async assertControl(lifecycleManager: any, instanceId: string): Promise<void> {
    const run = await loadRun(lifecycleManager, instanceId);
    const permitted = run ? await this.can(RUN_CONTROL, run) : await this.seesAllClientRuns();
    if (!permitted) throw runNotFound(instanceId);
  }

  /** The scope for lists, or null when the caller may be listed nothing. */
  async listScope(): Promise<IInstanceListScope | null> {
    return runListScope(await this.caller());
  }

  /** Whether the caller sees every run of their client. */
  async seesAllClientRuns(): Promise<boolean> {
    return seesAllClientRuns((await this.caller()).principal);
  }

  /**
   * Whether the caller may publish an event into `tenantId`. Events wake the
   * steps waiting on them in that tenant only, so the tenant must be the
   * caller's own client, unless the caller holds a platform role.
   */
  async mayPublishTo(tenantId: string | null | undefined): Promise<boolean> {
    const { principal } = await this.caller();
    if (isPlatformPrincipal(principal)) return true;
    if (!principal.userId) return false;
    const tenant = text(tenantId);
    if (!tenant) return !!principal.clientKey;
    return isCurrentClient(principal, tenant);
  }
}
