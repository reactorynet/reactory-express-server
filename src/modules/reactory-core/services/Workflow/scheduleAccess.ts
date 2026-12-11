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
 * of a platform role. A stored schedule that carries `ownerId` and `clientId`
 * is described with them, so the owner and the client boundary apply as the
 * rule states.
 *
 * Nothing here loads anything: the service hands in the registry and the
 * scheduler's entries.
 */
import type { IWorkflowScheduleAccessResource } from '@reactory/server-modules/reactory-core/workflow/access/types';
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

/** A schedule, described as the access service's schedule resource. */
export function scheduleAccessResource(entry: any): IWorkflowScheduleAccessResource {
  const config = scheduleConfigOf(entry) ?? {};
  const id = text(config.id);
  return {
    kind: 'schedule',
    ...(id ? { id } : {}),
    ownerId: text(config.ownerId),
    clientId: text(config.clientId),
  };
}

/** The workflow id a schedule starts, as the scheduler hands it to the runner. */
export function scheduleWorkflowId(entry: any): string | null {
  return text(scheduleConfigOf(entry)?.workflow?.id);
}

/**
 * The registry entry a schedule starts: the one the runner picks for the
 * schedule's `workflow.id`, else the one its `nameSpace`, `name` and `version`
 * name. Undefined when neither is registered.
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
  const nameSpace = text(workflow.nameSpace);
  const name = text(workflow.name);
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
