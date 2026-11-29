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

import { ARCHIVE_WINDOW_ENV_KEY } from '../../services/Workflow/archiveRetention';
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

/**
 * #169 item 3 / R2 — which WINDOW the env-gated timer may use.
 *
 * `resolveArchiveWindowDays()` is raise-only (`max(override, env ?? 30)`), which is
 * correct for the purge's "two clocks" assertion but has a consequence the timer
 * must not hide: passing `WORKFLOW_RETENTION_DAYS` as `olderThanDays` no longer
 * sets the window, because a value BELOW the configured window is clamped up.
 * Before #169 a timer at `WORKFLOW_RETENTION_DAYS=7` archived on 7 days; with the
 * clamp it archives on `max(7, 30) = 30`. That is the opposite of what item 2 is
 * trying to achieve, and it used to happen silently.
 *
 * So the timer stops passing the value at all (`olderThanDays: undefined`) — the
 * window has exactly ONE source of truth, `REACTORY_WORKFLOW_ARCHIVE_DAYS` (or the
 * built-in default) — and a change of behaviour is REPORTED rather than quiet.
 *
 * `WORKFLOW_RETENTION_DAYS` therefore means one thing now: whether the timer runs.
 * It stays required, so enabling retention is still explicit and opt-in.
 */
export interface IRetentionTimerWindowInput {
  /** Raw `WORKFLOW_RETENTION_DAYS`. Used for reporting, never as the window. */
  retentionDays?: number | string | null;
  /** Raw `REACTORY_WORKFLOW_ARCHIVE_DAYS`, if configured. */
  canonicalWindow?: number | string | null;
  /** The window the archive actually uses — `resolveArchiveWindowDays()`. */
  effectiveWindowDays: number;
}

export interface IRetentionTimerWindowDecision {
  /**
   * Always `undefined`: the timer must not narrow (or appear to set) the window.
   * Kept in the decision so the call site cannot reintroduce `days` by accident.
   */
  olderThanDays: undefined;
  /** The window the archive will use, for logging. */
  effectiveWindowDays: number;
  /** Log this verbatim when present — the legacy value no longer decides. */
  warning?: string;
}

export function describeRetentionTimerWindow(
  input: IRetentionTimerWindowInput,
): IRetentionTimerWindowDecision {
  const days = DAYS(input?.retentionDays);
  const canonical = input?.canonicalWindow;
  const canonicalText =
    canonical === null || canonical === undefined ? '' : String(canonical).trim();
  const canonicalConfigured = canonicalText !== '';
  const effectiveWindowDays = Math.max(1, Math.trunc(Number(input?.effectiveWindowDays) || 0));

  const decision: IRetentionTimerWindowDecision = { olderThanDays: undefined, effectiveWindowDays };

  if (canonicalConfigured) {
    if (Number(canonicalText) === days) return decision;
    decision.warning =
      `Workflow retention: WORKFLOW_RETENTION_DAYS=${days} is being used only as the enable ` +
      `switch; the archive window is ${effectiveWindowDays} day(s) from ${ARCHIVE_WINDOW_ENV_KEY} ` +
      '(the value the purge workflow also reads).';
    return decision;
  }

  if (days !== effectiveWindowDays) {
    decision.warning =
      `Workflow retention: WORKFLOW_RETENTION_DAYS=${days} enables the timer but does not set the ` +
      `archive window — it is now ${effectiveWindowDays} day(s), the built-in default, because ` +
      `${ARCHIVE_WINDOW_ENV_KEY} is unset (#169: a narrower value here would be clamped up to that ` +
      `default by the shared raise-only resolver, so it is no longer used as the window). ` +
      `Set ${ARCHIVE_WINDOW_ENV_KEY}=${days} to archive on ${days} day(s).`;
  }

  return decision;
}