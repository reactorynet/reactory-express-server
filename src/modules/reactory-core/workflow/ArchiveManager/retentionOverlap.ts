/**
 * B5 — the retention overlap guard.
 *
 * Two mechanisms can remove terminal workflow instances:
 *
 *  1. `WORKFLOW_RETENTION_DAYS` — an env-gated timer inside `WorkflowRunner`.
 *  2. `core.ArchiveWorkflowRuns@1.0.0` — a scheduled YAML workflow that calls
 *     the same archive-then-delete service.
 *
 * Letting both run is not data-loss anymore (both archive before deleting), but
 * it doubles the read load on a collection that is already the slowest thing in
 * the platform, and two interleaved runs make the manifests harder to reason
 * about. The ticket requires that the YAML workflow and the env timer "must
 * never both run on the same data".
 *
 * This module is the decision, extracted so it can be unit-tested without
 * booting a `WorkflowRunner`: given the configured retention days and the number
 * of schedules registered for the archive workflow, say which mechanism wins.
 */

import { ARCHIVE_WORKFLOW_ID } from './WorkflowArchiveService';

export interface IRetentionOverlapInput {
  /** Raw `WORKFLOW_RETENTION_DAYS`. Anything non-positive disables the timer. */
  retentionDays?: number | string | null;
  /** Number of schedules registered for {@link ARCHIVE_WORKFLOW_ID}. */
  archiveScheduleCount: number;
}

export interface IRetentionOverlapDecision {
  /** Both mechanisms are enabled: the env timer must stand down. */
  conflict: boolean;
  /** Whether the env-gated timer should start at all. */
  timerShouldRun: boolean;
  /** Warning to log verbatim when `conflict` is true. */
  message?: string;
}

const DAYS = (value: number | string | null | undefined): number => {
  if (value === null || value === undefined || value === '') return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

/**
 * Decide whether the env-gated retention timer may run.
 *
 * - retention disabled → no conflict, no timer.
 * - retention enabled, archive workflow NOT scheduled → timer runs.
 * - retention enabled, archive workflow scheduled → CONFLICT; the scheduled
 *   workflow wins and the timer is not started.
 */
export function assessRetentionOverlap(
  input: IRetentionOverlapInput,
): IRetentionOverlapDecision {
  const days = DAYS(input?.retentionDays);
  const archiveScheduleCount = Math.max(0, Math.trunc(Number(input?.archiveScheduleCount) || 0));

  if (days <= 0) {
    return { conflict: false, timerShouldRun: false };
  }

  if (archiveScheduleCount === 0) {
    return { conflict: false, timerShouldRun: true };
  }

  return {
    conflict: true,
    timerShouldRun: false,
    message:
      `Workflow retention CONFLICT: WORKFLOW_RETENTION_DAYS=${days} is set AND ` +
      `${ARCHIVE_WORKFLOW_ID} has ${archiveScheduleCount} active schedule(s). ` +
      'Both archive-and-delete the same terminal instances, so the env-gated timer is DISABLED ' +
      'and the scheduled archive workflow is the only retention path. ' +
      'Unset WORKFLOW_RETENTION_DAYS (or remove the schedule) to change which one runs.',
  };
}
