/**
 * Which version of a workflow a schedule runs, and whether a newer one exists.
 *
 * A personal schedule on a user-owned workflow its owner does not own is
 * stored pinned to a version (the newest registered one when its owner names
 * none) and keeps running that version when the workflow's author publishes
 * another: a shared run acts on a version its starter chose
 * (`workflow/YamlFlow/execution/RunAuthority.ts`). Moving it is an update the
 * schedule's owner makes. Every other schedule may still leave the version out
 * and follow the newest.
 */
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { compareDefinitionVersions } from '@reactory/server-modules/reactory-core/workflow/definitions/versions';
import { isSharedFor } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/RunAuthority';
import { scheduleConfigOf, scheduleTargetWorkflow } from './scheduleAccess';
import { selectWorkflowByName, type IRegisteredWorkflowEntry } from './workflowAccess';

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Whether a schedule owned by `scheduleOwnerId` that runs `workflow` must name a version. */
export function scheduleMustBePinned(workflow: IRegisteredWorkflowEntry | null | undefined, scheduleOwnerId: unknown): boolean {
  return isSharedFor(workflow as any, scheduleOwnerId);
}

/**
 * The version a new personal schedule is stored with: the one asked for, or,
 * when none is and the workflow belongs to someone else, the version found
 * for it (the newest registered one).
 */
export function pinnedScheduleVersion(
  requested: string | undefined | null,
  workflow: IRegisteredWorkflowEntry,
  scheduleOwnerId: unknown,
): string | undefined {
  const asked = text(requested);
  if (asked) return asked;
  return scheduleMustBePinned(workflow, scheduleOwnerId) ? String(workflow.version) : undefined;
}

/**
 * Throws unless the caller may make a change that moves a schedule from
 * `current` to `next` version of a workflow its owner does not own: only the
 * schedule's owner moves it.
 */
export function assertMayMoveScheduleVersion(options: {
  workflow: IRegisteredWorkflowEntry;
  scheduleOwnerId: string;
  callerId: string | null | undefined;
  current: string | null;
  next: string | null;
  scheduleId: string;
}): void {
  if (!scheduleMustBePinned(options.workflow, options.scheduleOwnerId)) return;
  if ((options.current ?? null) === (options.next ?? null)) return;
  if (options.callerId && String(options.callerId) === String(options.scheduleOwnerId)) return;
  throw new InsufficientPermissions(
    'Only the schedule\'s owner moves it to another version of a workflow that belongs to someone else',
    { scheduleId: options.scheduleId },
  );
}

/** What a schedule says about its workflow's versions, for the API. */
export interface IScheduleVersionFields {
  /** The version the schedule names; null when it follows the newest. */
  pinnedVersion: string | null;
  /** The newest registered version of the workflow it runs, when registered. */
  latestVersion: string | null;
  /** Whether the workflow has a registered version newer than the pinned one. */
  newerVersionAvailable: boolean;
}

/** The version fields of a schedule (a scheduler entry or a stored schedule). */
export function scheduleVersionFields(entry: any, registered: IRegisteredWorkflowEntry[]): IScheduleVersionFields {
  const workflow = scheduleConfigOf(entry)?.workflow ?? {};
  const pinnedVersion = text(workflow.version);
  const running = scheduleTargetWorkflow(registered, entry);
  const nameSpace = text(workflow.nameSpace) ?? text(running?.nameSpace);
  const name = text(workflow.name) ?? text(running?.name);
  const latest = nameSpace && name ? selectWorkflowByName(registered, nameSpace, name) : undefined;
  const latestVersion = latest ? text(latest.version) : null;
  return {
    pinnedVersion,
    latestVersion,
    newerVersionAvailable: !!pinnedVersion && !!latestVersion && compareDefinitionVersions(latestVersion, pinnedVersion) > 0,
  };
}
