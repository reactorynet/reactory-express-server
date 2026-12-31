/**
 * Checks made each time a schedule fires, before its run starts.
 *
 * The scheduler calls the check after it has won the slot lock (so only one
 * server checks, and only one acts on a refusal) and before it counts the run.
 *
 * Platform schedules (files, and database schedules without an owner) are not
 * checked: they fire exactly as before.
 *
 * A schedule with an owner (plan section 3.4) fires only when:
 *
 * 1. the owner still exists and is not deleted;
 * 2. the schedule's client still exists and the owner still has an enabled
 *    membership in it;
 * 3. the workflow it starts is registered, and the owner may still `execute`
 *    it, as the access service decides for the owner in that client. A
 *    user-owned workflow (or the pinned version of one) that was disabled or
 *    deleted after this server registered it counts as one the owner may no
 *    longer run;
 * 4. a schedule on a user-owned workflow that belongs to someone other than
 *    the schedule's owner names the version it runs. Such a schedule is stored
 *    pinned (`services/Workflow/scheduleVersions.ts`); one without a version
 *    (made before that rule) would follow whatever its author publishes next,
 *    so it is disabled instead of run;
 * 5. for an owner who does not administer workflows in the client, the client's
 *    limits (`scheduleLimits.ts`) allow it: the previous firing was at least the
 *    minimum interval ago, and fewer runs of this schedule are in progress than
 *    the concurrency limit.
 *
 * A failure of 1, 2, 3 or 4 disables the schedule with the reason (`disable:
 * true`): nothing runs, there is no fallback to another identity, and the
 * scheduler notifies the owner (`scheduleNotices.ts`). A lookup that fails
 * (the database is unreachable), a workflow that is not registered on this
 * server yet, and a limit only skip this firing.
 *
 * Before all of these, a schedule (owned or not) that starts a user-owned
 * workflow skips its slot while the schedule's client has not turned
 * user-owned workflows on (`definitions/userWorkflowsSwitch.ts`). It stays
 * enabled, is not disabled by the checks above, and fires again once the
 * switch is on.
 */
import logger from '../../../../logging';
import type { ScheduleSource } from './ScheduleStore';
import { loadScheduleOwner, ScheduleOwnerError, type IScheduleOwner } from './scheduleOwner';
import { readClientScheduleLimits } from './scheduleLimits';
import { WorkflowAccessService } from '../access/WorkflowAccessService';
import type { IWorkflowAccessResource, IWorkflowPrincipal } from '../access/types';
import { isRetiredWorkflowEntry, USER_WORKFLOW_NAMESPACE_PREFIX } from '../definitions/userWorkflowEntry';
import { isUserWorkflowsEnabled } from '../definitions/userWorkflowsSwitch';
import { isSharedFor } from '../YamlFlow/execution/RunAuthority';
import {
  isHiddenWorkflow,
  workflowAccessResource,
  type IRegisteredWorkflowEntry,
} from '../../services/Workflow/workflowAccess';

export interface IScheduleFiringCheckInput {
  scheduleId: string;
  source: ScheduleSource;
  /** Owner's user id (hex) for an owned database schedule; null otherwise. */
  ownerId: string | null;
  clientId: string | null;
  clientKey: string | null;
  workflow: { nameSpace?: string; name?: string; version?: string };
  /** The slot being fired. */
  slot: Date;
  /** When the schedule last fired, if ever. */
  lastRunAt?: Date | null;
  /** The schedule's own concurrency setting, if any. */
  maxConcurrent?: number | null;
  /** Whether this server is still starting the schedule's previous run. */
  isRunning?: boolean;
}

export type ScheduleFiringDecision =
  | { allow: true }
  | {
      allow: false;
      /** Recorded as the schedule's `disabledReason` and logged. */
      reason: string;
      /** Disable the schedule (database schedules only), not just skip this firing. */
      disable: boolean;
    };

export type ScheduleFiringCheck = (input: IScheduleFiringCheckInput) => Promise<ScheduleFiringDecision>;

/** What the checks need from the rest of the server. Every member is replaceable in tests. */
export interface IScheduleFiringCheckDependencies {
  /** The registered workflow a schedule starts: its pinned version, else the newest. */
  findWorkflow: (nameSpace: string, name: string, version?: string) => IRegisteredWorkflowEntry | undefined;
  /** Whether `principal` may `execute` the workflow. */
  mayExecute: (resource: IWorkflowAccessResource, principal: IWorkflowPrincipal) => Promise<boolean>;
  /** The owner, their client and their principal there. Throws `ScheduleOwnerError`. */
  loadOwner: (input: IScheduleFiringCheckInput & { ownerId: string }) => Promise<IScheduleOwner>;
  /** Runs of this schedule not yet finished. */
  countActiveRuns: (input: IScheduleFiringCheckInput, workflow: IRegisteredWorkflowEntry) => Promise<number>;
  /**
   * A registered version of the workflow (the pinned one, else any) that was
   * disabled or deleted after registration, when `findWorkflow` finds none
   * still usable.
   */
  findRetiredWorkflow?: (nameSpace: string, name: string, version?: string) => IRegisteredWorkflowEntry | undefined;
  /** Whether a client (key or id) has turned user-owned workflows on. Default: the client setting. */
  isUserWorkflowsEnabled?: (client: string) => Promise<boolean>;
}

const ALLOW: ScheduleFiringDecision = { allow: true };

const skip = (reason: string): ScheduleFiringDecision => ({ allow: false, reason, disable: false });
const disable = (reason: string): ScheduleFiringDecision => ({ allow: false, reason, disable: true });

/**
 * A skip when the schedule starts a user-owned workflow (one in a `user-`
 * namespace) and its client has not turned user-owned workflows on; else null.
 */
async function userWorkflowSwitchSkip(
  input: IScheduleFiringCheckInput,
  dependencies: IScheduleFiringCheckDependencies,
): Promise<ScheduleFiringDecision | null> {
  const nameSpace = String(input.workflow?.nameSpace || '');
  if (!nameSpace.startsWith(USER_WORKFLOW_NAMESPACE_PREFIX)) return null;
  const client = input.clientKey || input.clientId;
  const read = dependencies.isUserWorkflowsEnabled ?? isUserWorkflowsEnabled;
  let enabled = false;
  try {
    enabled = !!client && (await read(client)) === true;
  } catch {
    enabled = false;
  }
  return enabled ? null : skip('User-owned workflows are not enabled for this client; the schedule stays enabled and fires again once they are');
}

const minuteOf = (date: Date): number => {
  const copy = new Date(date.getTime());
  copy.setSeconds(0, 0);
  return copy.getTime();
};

/** The checks above, for one firing. */
export async function checkScheduleMayFire(
  input: IScheduleFiringCheckInput,
  dependencies: IScheduleFiringCheckDependencies,
): Promise<ScheduleFiringDecision> {
  const switchedOff = await userWorkflowSwitchSkip(input, dependencies);
  if (switchedOff) return switchedOff;
  if (input.source !== 'database' || !input.ownerId) return ALLOW;
  const ownerId = input.ownerId;

  let owner: IScheduleOwner;
  try {
    owner = await dependencies.loadOwner({ ...input, ownerId });
  } catch (error) {
    if (error instanceof ScheduleOwnerError && error.code !== 'LOOKUP_FAILED') return disable(error.message);
    return skip(`The owner could not be checked: ${(error as Error)?.message ?? error}`);
  }

  const nameSpace = input.workflow.nameSpace || '';
  const name = input.workflow.name || '';
  const workflowLabel = `${nameSpace}.${name}${input.workflow.version ? `@${input.workflow.version}` : ''}`;
  const workflow = dependencies.findWorkflow(nameSpace, name, input.workflow.version || undefined);
  if (!workflow) {
    // Disabled or deleted, rather than not synced to this server yet.
    const retired = dependencies.findRetiredWorkflow?.(nameSpace, name, input.workflow.version || undefined);
    if (retired) return disable(`The owner may no longer run workflow ${workflowLabel}: it was ${retired.retired?.reason ?? 'disabled or deleted'}`);
    return skip(`Workflow ${workflowLabel} is not registered on this server`);
  }
  const mayExecute = !isHiddenWorkflow(workflow)
    && await dependencies.mayExecute(workflowAccessResource(workflow), owner.principal);
  if (!mayExecute) {
    // The switch may have been turned off since the first check: skip, never disable for it.
    const offSince = await userWorkflowSwitchSkip(input, dependencies);
    if (offSince) return offSince;
    return disable(`The owner may no longer run workflow ${workflowLabel}`);
  }
  if (!input.workflow.version && isSharedFor(workflow, ownerId)) {
    return disable(
      `Workflow ${workflowLabel} belongs to someone else and this schedule names no version of it; ` +
      'its owner has to choose the version it runs before it can fire again',
    );
  }

  if (owner.isWorkflowAdmin) return ALLOW;

  const limits = readClientScheduleLimits(owner.client);
  if (limits.minIntervalMinutes > 0 && input.lastRunAt) {
    const sinceLast = minuteOf(input.slot) - minuteOf(new Date(input.lastRunAt));
    if (sinceLast >= 0 && sinceLast < limits.minIntervalMinutes * 60_000) {
      return skip(`The previous firing was less than ${limits.minIntervalMinutes} minute(s) ago`);
    }
  }
  const maxConcurrent = Math.min(
    input.maxConcurrent && input.maxConcurrent > 0 ? input.maxConcurrent : limits.maxConcurrent,
    limits.maxConcurrent,
  );
  const active = await dependencies.countActiveRuns(input, workflow);
  if (active >= maxConcurrent) {
    return skip(`${active} run(s) of this schedule are still in progress; the limit is ${maxConcurrent}`);
  }
  return ALLOW;
}

/** Instance statuses that count as in progress: Runnable (0) and Suspended (1). */
const ACTIVE_STATUSES = [0, 1];
const ACTIVE_RUN_QUERY_LIMIT = 500;

/** The runner members the default dependencies use. */
export interface IFiringCheckRunner {
  getWorkflowByName(nameSpace: string, name: string, version?: string): any;
  getRegisteredWorkflows?(): any[];
}

/**
 * The runs of a schedule still in progress, from the engine's persistence: the
 * instances of the workflow in the schedule's client, Runnable or Suspended,
 * whose origin names the schedule. Without a persistence provider that can be
 * queried, the scheduler's own in-flight flag is all there is.
 */
export function countActiveScheduleRuns(runner: IFiringCheckRunner): IScheduleFiringCheckDependencies['countActiveRuns'] {
  return async (input, workflow) => {
    // The runner keeps its provider private; it is read here without changing the runner.
    const persistence: any = (runner as any)?.persistence;
    if (!persistence || typeof persistence.queryWorkflowInstances !== 'function') return input.isRunning ? 1 : 0;
    try {
      const { instances } = await persistence.queryWorkflowInstances({
        ...(input.clientKey ? { tenantId: input.clientKey } : {}),
        workflowDefinitionId: `${workflow.nameSpace}.${workflow.name}@*`,
        status: ACTIVE_STATUSES,
        take: ACTIVE_RUN_QUERY_LIMIT,
      });
      const ofSchedule = (instances || []).filter((instance: any) => instance?.data?.__origin?.scheduleId === input.scheduleId);
      return Math.max(ofSchedule.length, input.isRunning ? 1 : 0);
    } catch (error) {
      logger.warn(`Schedule ${input.scheduleId}: runs in progress could not be counted (${(error as Error)?.message ?? error})`);
      return input.isRunning ? 1 : 0;
    }
  };
}

/** The production dependencies, for a runner. */
export function defaultFiringCheckDependencies(runner: IFiringCheckRunner): IScheduleFiringCheckDependencies {
  let access: WorkflowAccessService | null = null;
  return {
    findWorkflow: (nameSpace, name, version) => runner.getWorkflowByName(nameSpace, name, version),
    mayExecute: async (resource, principal) => {
      // The runner's context is only used for the access service's log lines.
      if (!access) access = new WorkflowAccessService({}, (runner as any)?.context);
      return access.can('execute', resource, principal);
    },
    loadOwner: (input) => loadScheduleOwner(input),
    countActiveRuns: countActiveScheduleRuns(runner),
    findRetiredWorkflow: (nameSpace, name, version) => (runner.getRegisteredWorkflows?.() || [])
      .find((entry: any) => entry?.nameSpace === nameSpace && entry?.name === name
        && (!version || entry?.version === version) && isRetiredWorkflowEntry(entry)),
  };
}

/** The firing check the scheduler uses, bound to its runner (or to other dependencies). */
export function createScheduleFiringCheck(dependencies: IScheduleFiringCheckDependencies): ScheduleFiringCheck {
  return (input) => checkScheduleMayFire(input, dependencies);
}
