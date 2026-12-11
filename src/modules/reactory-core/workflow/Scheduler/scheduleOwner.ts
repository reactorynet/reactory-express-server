/**
 * The owner of a database schedule, as the scheduler and the workflow service
 * need to see them when the owner is not the one asking: at each firing, and
 * when a workflow administrator changes someone else's schedule.
 *
 * The owner is loaded the way a run's identity is (`WorkflowIdentity.ts`): by
 * id, refused when missing or deleted. The client is loaded by its key and must
 * be the schedule's client. The owner's workflow principal is then built for
 * that client exactly as for a signed-in caller (`access/principal.ts`): only
 * enabled memberships of that client count.
 */
import { resolveWorkflowClient, resolveWorkflowUser, isWorkflowIdentityError } from '../YamlFlow/execution/WorkflowIdentity';
import {
  buildWorkflowPrincipal,
  findBusinessUnitsForUser,
  findTeamIdsForUser,
  idOf,
  type WorkflowBusinessUnitLookup,
  type WorkflowTeamLookup,
} from '../access/principal';
import { holdsAnyClientRole, isPlatformPrincipal, WORKFLOW_ADMIN_ROLES } from '../access/policy';
import type { IWorkflowPrincipal } from '../access/types';

/** Why an owner cannot act any more. `LOOKUP_FAILED` may be transient; the others are not. */
export type ScheduleOwnerProblem =
  | 'OWNER_NOT_FOUND'
  | 'OWNER_DELETED'
  | 'CLIENT_NOT_FOUND'
  | 'NO_MEMBERSHIP'
  | 'LOOKUP_FAILED';

export class ScheduleOwnerError extends Error {
  readonly code: ScheduleOwnerProblem;

  constructor(code: ScheduleOwnerProblem, message: string) {
    super(message);
    this.name = 'ScheduleOwnerError';
    this.code = code;
  }
}

export interface IScheduleOwner {
  user: any;
  client: any;
  principal: IWorkflowPrincipal;
  /** Administers workflows in the schedule's client, or holds a platform role. Such an owner is not limited. */
  isWorkflowAdmin: boolean;
}

export interface IScheduleOwnerLookups {
  findTeamIds?: WorkflowTeamLookup;
  findBusinessUnits?: WorkflowBusinessUnitLookup;
}

let lookups: Required<IScheduleOwnerLookups> = {
  findTeamIds: findTeamIdsForUser,
  findBusinessUnits: findBusinessUnitsForUser,
};

/** Replace the team and business unit lookups (tests). Users and clients come from `setWorkflowIdentityLoaders`. */
export function setScheduleOwnerLookups(overrides: IScheduleOwnerLookups): void {
  lookups = { ...lookups, ...overrides } as Required<IScheduleOwnerLookups>;
}

export function resetScheduleOwnerLookups(): void {
  lookups = { findTeamIds: findTeamIdsForUser, findBusinessUnits: findBusinessUnitsForUser };
}

/** Whether a principal administers workflows in its client, or holds a platform role. */
export function isWorkflowAdminPrincipal(principal: IWorkflowPrincipal | null | undefined): boolean {
  if (!principal) return false;
  return isPlatformPrincipal(principal) || holdsAnyClientRole(principal, WORKFLOW_ADMIN_ROLES);
}

/** Whether the user has at least one enabled membership in the client. */
export function hasEnabledMembership(user: any, clientId: string): boolean {
  const memberships = Array.isArray(user?.memberships) ? user.memberships : [];
  return memberships.some((membership: any) =>
    membership && membership.enabled !== false && idOf(membership.clientId) === clientId);
}

const IDENTITY_PROBLEMS: Record<string, ScheduleOwnerProblem> = {
  USER_NOT_FOUND: 'OWNER_NOT_FOUND',
  USER_DELETED: 'OWNER_DELETED',
  CLIENT_NOT_FOUND: 'CLIENT_NOT_FOUND',
  LOOKUP_FAILED: 'LOOKUP_FAILED',
};

/**
 * Load a schedule's owner and client and build the owner's principal there.
 * Throws `ScheduleOwnerError` when the owner is missing or deleted, the client
 * is missing or is not the schedule's, or the owner has no enabled membership
 * in it.
 */
export async function loadScheduleOwner(schedule: {
  ownerId: string;
  clientId: string | null;
  clientKey: string | null;
}): Promise<IScheduleOwner> {
  const ownerId = String(schedule.ownerId);
  let user: any;
  let client: any;
  try {
    user = await resolveWorkflowUser({ userId: ownerId });
    if (!schedule.clientKey) {
      throw new ScheduleOwnerError('CLIENT_NOT_FOUND', 'The schedule names no client');
    }
    client = await resolveWorkflowClient(schedule.clientKey);
  } catch (error) {
    if (error instanceof ScheduleOwnerError) throw error;
    if (isWorkflowIdentityError(error)) {
      const code = IDENTITY_PROBLEMS[error.code] || 'LOOKUP_FAILED';
      throw new ScheduleOwnerError(code, describeProblem(code, ownerId, schedule.clientKey, error.message));
    }
    throw new ScheduleOwnerError('LOOKUP_FAILED', `The schedule's owner could not be loaded: ${(error as Error)?.message ?? error}`);
  }

  const clientId = idOf(client?._id);
  if (schedule.clientId && clientId !== String(schedule.clientId)) {
    throw new ScheduleOwnerError('CLIENT_NOT_FOUND', `The schedule's client "${schedule.clientKey}" does not exist`);
  }
  if (!clientId || !hasEnabledMembership(user, clientId)) {
    throw new ScheduleOwnerError('NO_MEMBERSHIP', `The owner no longer has an enabled membership in client "${schedule.clientKey}"`);
  }

  let teamIds: string[] = [];
  let businessUnits: Awaited<ReturnType<WorkflowBusinessUnitLookup>> = [];
  try {
    [teamIds, businessUnits] = await Promise.all([lookups.findTeamIds(ownerId), lookups.findBusinessUnits(ownerId)]);
  } catch (error) {
    throw new ScheduleOwnerError('LOOKUP_FAILED', `The owner's teams could not be loaded: ${(error as Error)?.message ?? error}`);
  }
  const principal = buildWorkflowPrincipal(user, client, { teamIds, businessUnits });
  return { user, client, principal, isWorkflowAdmin: isWorkflowAdminPrincipal(principal) };
}

function describeProblem(code: ScheduleOwnerProblem, ownerId: string, clientKey: string | null, detail: string): string {
  switch (code) {
    case 'OWNER_NOT_FOUND':
      return 'The schedule\'s owner no longer exists';
    case 'OWNER_DELETED':
      return 'The schedule\'s owner has been deleted';
    case 'CLIENT_NOT_FOUND':
      return `The schedule's client "${clientKey}" does not exist`;
    default:
      return `The schedule's owner ${ownerId} could not be loaded: ${detail}`;
  }
}
