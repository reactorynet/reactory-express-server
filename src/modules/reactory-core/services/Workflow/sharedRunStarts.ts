/**
 * Starts made by a shared run (`invoke_workflow`), as `ReactoryWorkflowService`
 * checks them.
 *
 * A shared run acts with no more authority than the owners of the workflows it
 * runs (`workflow/YamlFlow/execution/RunAuthority.ts`). So a workflow it starts
 * must be one the run's own user may start (the service's usual check) and one
 * every constraining owner may start, as the access service decides for each
 * owner in the client of their workflow. An owner who no longer exists, is
 * deleted, or has no enabled membership in that client may start nothing.
 *
 * Before that, the target itself must be one a shared run may start at all
 * (`assertSharedRunMayStartTarget`): a user-owned workflow, or a platform
 * workflow an operator marked with `startFromSharedRuns`
 * (`workflow/YamlFlow/policy/SharedRunStartPolicy.ts`). Every other target is
 * refused before anything starts. The refusal says why only to a starter who
 * may already view the target; anyone else gets the answer an unknown
 * workflow gets, so a run reveals nothing about platform workflows its author
 * or starter cannot see.
 */
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { loadScheduleOwner, ScheduleOwnerError, type IScheduleOwner } from '../../workflow/Scheduler/scheduleOwner';
import type { IWorkflowAccessResource, IWorkflowPrincipal } from '../../workflow/access/types';
import type { IRunAuthorityOwner } from '../../workflow/YamlFlow/execution/RunAuthority';
import { isUserOwnedWorkflowEntry } from '../../workflow/definitions/userWorkflowEntry';
import {
  isHiddenWorkflow,
  startableFromSharedRuns,
  workflowNotRegisteredError,
  type IRegisteredWorkflowEntry,
} from './workflowAccess';

/** Loads an owner and their principal in a client. Throws `ScheduleOwnerError`. */
export type WorkflowOwnerLoader = (owner: IRunAuthorityOwner) => Promise<Pick<IScheduleOwner, 'principal'>>;

const defaultOwnerLoader: WorkflowOwnerLoader = (owner) =>
  loadScheduleOwner({ ownerId: owner.userId, clientId: null, clientKey: owner.clientKey });

let ownerLoader: WorkflowOwnerLoader = defaultOwnerLoader;

/** Replace how owners are loaded (tests). `null` restores the default. */
export function setSharedRunOwnerLoader(loader: WorkflowOwnerLoader | null): void {
  ownerLoader = loader || defaultOwnerLoader;
}

export interface ISharedRunStartCheck {
  /** The workflow being started, for messages. */
  workflowId: string;
  /** The access resource of the workflow being started. */
  resource: IWorkflowAccessResource;
  /** The owners whose authority bounds the run that is starting it. */
  owners: IRunAuthorityOwner[];
  /** Whether a principal may `execute` the resource. */
  mayExecute: (resource: IWorkflowAccessResource, principal: IWorkflowPrincipal) => Promise<boolean>;
}

const OWNER_PROBLEMS: Record<string, string> = {
  OWNER_NOT_FOUND: 'no longer exists',
  OWNER_DELETED: 'has been deleted',
  CLIENT_NOT_FOUND: 'belongs to a client that does not exist',
  NO_MEMBERSHIP: 'no longer has an enabled membership in the workflow\'s client',
};

/**
 * Throws `InsufficientPermissions` unless every owner may start the workflow.
 * Owners are checked one at a time, in order; the first refusal ends the check.
 */
export async function assertOwnersMayStart(check: ISharedRunStartCheck): Promise<void> {
  for (const owner of check.owners) {
    let principal: IWorkflowPrincipal;
    try {
      ({ principal } = await ownerLoader(owner));
    } catch (error) {
      const problem = error instanceof ScheduleOwnerError ? OWNER_PROBLEMS[error.code] : undefined;
      throw new InsufficientPermissions(
        `Workflow ${check.workflowId} cannot be started from this run: the owner of a workflow this run is part of ` +
          `${problem ?? `could not be checked (${(error as Error)?.message ?? error})`}`,
        { workflowId: check.workflowId, ownerId: owner.userId },
      );
    }
    if (!(await check.mayExecute(check.resource, principal))) {
      throw new InsufficientPermissions(
        `Workflow ${check.workflowId} cannot be started from this run: it runs a workflow shared by its owner, ` +
          'and that owner may not start this one',
        { workflowId: check.workflowId, ownerId: owner.userId },
      );
    }
  }
}

export interface ISharedRunTargetCheck {
  /** The id being started, as given. */
  workflowId: string;
  /** The version the start names, for the unknown-workflow answer. */
  version: string;
  /** The registered entry the runner would start for `workflowId`, if any. */
  target: IRegisteredWorkflowEntry | null | undefined;
  /** Whether the run's user (the starter) may view the target. */
  starterMayView: (target: IRegisteredWorkflowEntry) => Promise<boolean>;
}

/** True when a shared run may start this entry at all (before the owner check). */
export const sharedRunMayStartTarget = (target: IRegisteredWorkflowEntry | null | undefined): boolean =>
  !!target && !isHiddenWorkflow(target) && (isUserOwnedWorkflowEntry(target as any) || startableFromSharedRuns(target));

/**
 * Throws unless a shared run may start the target: a user-owned workflow, or
 * a platform workflow marked `startFromSharedRuns`. A starter who may view the
 * target is told it is not marked; anyone else gets the error an unknown
 * workflow ends with, whether the target is missing, hidden from them, or
 * not marked.
 */
export async function assertSharedRunMayStartTarget(check: ISharedRunTargetCheck): Promise<void> {
  const { target } = check;
  if (sharedRunMayStartTarget(target)) return;
  if (target && !isHiddenWorkflow(target) && (await check.starterMayView(target))) {
    throw new InsufficientPermissions(
      `Workflow ${check.workflowId} cannot be started from this run: the run belongs to a workflow shared by its ` +
        'owner, and such a run may start only workflows owned by a person, or platform workflows an operator ' +
        'marked as safe to start from shared runs',
      { workflowId: check.workflowId },
    );
  }
  throw workflowNotRegisteredError(check.workflowId, check.version);
}
