/**
 * Access to workflow schedules, as `ReactoryWorkflowService` returns them.
 *
 * Two decisions, both made by `core.WorkflowAccessService`:
 *
 * 1. Whether the caller sees a schedule at all: they must be allowed to `view`
 *    the workflow it starts (the workflow rule, see `workflowAccess.ts`). A
 *    schedule whose workflow is not in the registry is treated like a start of
 *    an unregistered workflow: only workflow administrators see it.
 * 2. Whether the caller sees the schedule's settings that only an
 *    administrator may write: its free-form `properties` (merged into the
 *    run's input, so they can hold credentials) and its `runAs` identity. That
 *    is the access service's schedule rule: the owner, or a workflow
 *    administrator (ADMIN, WORKFLOW_ADMIN) of the client. Everyone else who
 *    sees the schedule gets it without them.
 *
 * Schedules loaded from files have no owner and no client, so today the second
 * decision allows workflow administrators of the caller's client and holders
 * of a platform role. A database schedule is described with its owner and
 * client, so the owner and the client boundary apply as the rule states.
 *
 * A personal schedule (a database schedule with an owner, see
 * `ownedSchedules.ts`) skips the first decision: the schedule rule alone
 * decides whether the caller sees it at all, so it is shown, with its
 * settings, to its owner and the workflow administrators of its client and to
 * nobody else, and its owner still sees it after losing access to the workflow.
 *
 * Nothing here loads anything: the service hands in the registry and the
 * scheduler's entries.
 */
import type { IWorkflowScheduleAccessResource } from '@reactory/server-modules/reactory-core/workflow/access/types';
import { USER_WORKFLOW_NAMESPACE_PREFIX } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowEntry';
import { findStartTarget, selectWorkflowByName, type IRegisteredWorkflowEntry } from './workflowAccess';

/** Settings returned only to callers the schedule rule allows. */
export const ADMIN_ONLY_SCHEDULE_FIELDS: readonly string[] = Object.freeze(['properties', 'runAs']);

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * The configuration of a scheduler entry: the entry's `config` when it has one
 * (an `IScheduledWorkflow`), else the entry itself (an already flattened
 * schedule).
 */
export function scheduleConfigOf(entry: any): any {
  if (!entry || typeof entry !== 'object') return null;
  return entry.config && typeof entry.config === 'object' ? entry.config : entry;
}

/**
 * A schedule, described as the access service's schedule resource.
 *
 * A database schedule carries its owner and client on the scheduler entry
 * (`IScheduledWorkflow.ownerId`, `clientId`, `clientKey`), not in its
 * configuration; those are read first, then the configuration's own fields.
 */
export function scheduleAccessResource(entry: any): IWorkflowScheduleAccessResource {
  const config = scheduleConfigOf(entry) ?? {};
  const holder = entry && typeof entry === 'object' && entry !== config ? entry : {};
  const id = text(config.id);
  return {
    kind: 'schedule',
    ...(id ? { id } : {}),
    ownerId: text(holder.ownerId) ?? text(config.ownerId),
    clientId: text(holder.clientId) ?? text(holder.clientKey) ?? text(config.clientId),
    ...(schedulesUserOwnedWorkflow(config) ? { userOwnedWorkflow: true } : {}),
  };
}

/**
 * Whether a schedule starts a user-owned workflow: its workflow sits in a
 * user namespace (`user-<ownerId>`, which only the definition store assigns).
 * The per-client switch for user-owned workflows then covers the schedule too.
 */
export function schedulesUserOwnedWorkflow(entry: any): boolean {
  const workflow = scheduleConfigOf(entry)?.workflow;
  if (!workflow || typeof workflow !== 'object') return false;
  const nameSpace = text(workflow.nameSpace) ?? text(workflow.id)?.split('.')[0] ?? null;
  return !!nameSpace && nameSpace.startsWith(USER_WORKFLOW_NAMESPACE_PREFIX);
}

/** The workflow id a schedule starts, as the scheduler hands it to the runner. */
export function scheduleWorkflowId(entry: any): string | null {
  return text(scheduleConfigOf(entry)?.workflow?.id);
}

/**
 * `nameSpace` and `name` from an unversioned id, `nameSpace.name`: the
 * namespace is everything before the first `.`, as workflow ids are parsed
 * elsewhere. Null for an id with a version (`@`) or without a `.`.
 */
export function unversionedWorkflowIdParts(workflowId: string | null): { nameSpace: string; name: string } | null {
  if (!workflowId || workflowId.includes('@')) return null;
  const dot = workflowId.indexOf('.');
  if (dot <= 0 || dot === workflowId.length - 1) return null;
  return { nameSpace: workflowId.slice(0, dot), name: workflowId.slice(dot + 1) };
}

/**
 * The registry entry a schedule starts, resolved as the scheduler resolves it:
 *
 * 1. the schedule's `workflow.id` as the runner matches it: a full
 *    `nameSpace.name@version`, a bare `name`, or a code workflow's class id;
 * 2. else `nameSpace` and `name`, from the schedule's fields or, when a field
 *    is missing, from an unversioned id `nameSpace.name` (the id a database
 *    schedule without a pinned version carries). That is the schedule's
 *    `version` when it names one, and the newest registered version when it
 *    does not.
 *
 * Undefined when the workflow is not registered, including a pinned version
 * that is not: the scheduler does not start such a schedule either.
 */
export function scheduleTargetWorkflow<T extends IRegisteredWorkflowEntry>(
  registered: T[],
  entry: any,
): T | undefined {
  const workflow = scheduleConfigOf(entry)?.workflow;
  if (!workflow || typeof workflow !== 'object') return undefined;
  const workflowId = text(workflow.id);
  const byId = workflowId ? findStartTarget(registered, workflowId) : undefined;
  if (byId) return byId;
  const fromId = unversionedWorkflowIdParts(workflowId);
  const nameSpace = text(workflow.nameSpace) ?? fromId?.nameSpace ?? null;
  const name = text(workflow.name) ?? fromId?.name ?? null;
  if (!nameSpace || !name) return undefined;
  return selectWorkflowByName(registered, nameSpace, name, text(workflow.version) ?? undefined);
}

const omitAdminOnly = (config: Record<string, any>): Record<string, any> => {
  const copy: Record<string, any> = { ...config };
  ADMIN_ONLY_SCHEDULE_FIELDS.forEach((field) => { delete copy[field]; });
  return copy;
};

/**
 * A copy of a schedule without the administrator-only settings. Works on both
 * shapes the service returns: a scheduler entry (`{ config, ... }`, where the
 * fields sit in `config`) and a flattened schedule (fields at the top level).
 * `properties` stays present as null, so a consumer reading it finds nothing
 * rather than a missing key. The original is not changed: scheduler entries
 * are the scheduler's live state.
 */
export function withoutAdminOnlySettings<T>(entry: T): T {
  if (!entry || typeof entry !== 'object') return entry;
  const source = entry as any;
  if (source.config && typeof source.config === 'object') {
    return { ...source, config: { ...omitAdminOnly(source.config), properties: null } } as T;
  }
  return { ...omitAdminOnly(source), properties: null } as T;
}
