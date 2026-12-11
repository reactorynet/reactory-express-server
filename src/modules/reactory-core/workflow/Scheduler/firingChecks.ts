/**
 * Checks made each time a schedule fires, before its run starts.
 *
 * The scheduler calls the check after it has won the slot lock (so only one
 * server checks, and only one acts on a refusal) and before it counts the run.
 *
 * WP-40 ships the hook and what happens on a refusal; the check itself allows
 * everything. WP-41 fills in `checkScheduleMayFire` for owned schedules
 * (plan section 3.4):
 *
 * - the owner still exists and is not deleted;
 * - the owner still has an enabled membership in the schedule's client;
 * - the owner may still execute the workflow;
 * - the per-user limits (number of schedules, minimum interval, concurrency).
 *
 * and, on a refusal, notifies the owner. A refusal with `disable: true` makes
 * the scheduler disable a database schedule with the reason and stop it, on
 * this server at once and on others at their next sync pass. Nothing runs, and
 * there is no fallback to another identity. A file schedule cannot be disabled
 * from here; a refusal only skips that firing.
 */
import type { ScheduleSource } from './ScheduleStore';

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

/** The firing-time check. WP-41 adds the owner, membership, permission and limit checks here. */
export const checkScheduleMayFire: ScheduleFiringCheck = async () => ({ allow: true });
