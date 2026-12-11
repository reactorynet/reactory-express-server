/**
 * Limits on the schedules of people who are not workflow administrators.
 *
 * A client sets them in its setting `workflow.schedules.limits`, read through
 * `partner.getSetting` like `workflow.restricted.outbound`. The setting is never
 * created when absent; a missing or malformed value means the default.
 *
 * | Field                 | Default | Meaning                                                    |
 * | --------------------- | ------- | ---------------------------------------------------------- |
 * | `maxSchedulesPerUser` | 10      | Live (not deleted) schedules one user may own in the client |
 * | `minIntervalMinutes`  | 15      | Shortest time a schedule's cron may leave between firings  |
 * | `maxConcurrent`       | 1       | Runs of one schedule that may be in progress at once       |
 *
 * The limits attach to the schedule's owner: a schedule whose owner administers
 * workflows in the client (ADMIN, WORKFLOW_ADMIN), or holds a platform role, is
 * not limited, whoever edits it. Platform (file) schedules are never limited.
 */
import cron from 'node-cron';

// cron-parser is loaded with require, as in Scheduler.ts.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const CronParser = require('cron-parser');

/** Name of the per-client setting. */
export const SCHEDULE_LIMITS_SETTING_NAME = 'workflow.schedules.limits';

export interface IScheduleLimits {
  maxSchedulesPerUser: number;
  minIntervalMinutes: number;
  maxConcurrent: number;
}

export const DEFAULT_SCHEDULE_LIMITS: Readonly<IScheduleLimits> = Object.freeze({
  maxSchedulesPerUser: 10,
  minIntervalMinutes: 15,
  maxConcurrent: 1,
});

/** A whole number at least `minimum`, else the fallback. */
const wholeNumber = (value: unknown, minimum: number, fallback: number): number => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
  const whole = Math.floor(number);
  return whole >= minimum ? whole : fallback;
};

/** The limits a setting's data describes, each missing or malformed field replaced by its default. */
export function normaliseScheduleLimits(data: unknown): IScheduleLimits {
  const source = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return {
    maxSchedulesPerUser: wholeNumber(source.maxSchedulesPerUser, 0, DEFAULT_SCHEDULE_LIMITS.maxSchedulesPerUser),
    minIntervalMinutes: wholeNumber(source.minIntervalMinutes, 0, DEFAULT_SCHEDULE_LIMITS.minIntervalMinutes),
    maxConcurrent: wholeNumber(source.maxConcurrent, 1, DEFAULT_SCHEDULE_LIMITS.maxConcurrent),
  };
}

/** The client's limits, from `workflow.schedules.limits`. Never creates the setting. */
export function readClientScheduleLimits(client: any): IScheduleLimits {
  if (!client || typeof client.getSetting !== 'function') return { ...DEFAULT_SCHEDULE_LIMITS };
  try {
    const setting = client.getSetting(SCHEDULE_LIMITS_SETTING_NAME, null, false);
    return normaliseScheduleLimits(setting?.data);
  } catch {
    return { ...DEFAULT_SCHEDULE_LIMITS };
  }
}

/** How far ahead the interval check looks, and how many firings it reads at most. */
const INTERVAL_HORIZON_MS = 366 * 24 * 60 * 60 * 1000;
const INTERVAL_MAX_FIRINGS = 5000;

/**
 * The shortest time, in milliseconds, between two consecutive firings of a cron
 * expression within the year after `from`, or null when it fires at most once
 * in that time. With `stopBelowMs` the search ends at the first gap shorter
 * than it, which is all a limit check needs.
 *
 * Every cron pattern repeats within a year (leap days aside), so a year of
 * firings shows its shortest gap. The search reads at most 5000 firings; a
 * pattern that fires more often than that in a year has a gap far below any
 * sensible limit, and the first 5000 show it.
 */
export function shortestCronIntervalMs(
  expression: string,
  options: { timezone?: string | null; from: Date; stopBelowMs?: number },
): number | null {
  if (!cron.validate(expression)) throw new Error(`Invalid cron expression: ${expression}`);
  const interval = CronParser.default.parse(expression, {
    tz: options.timezone || 'UTC',
    currentDate: options.from,
  });
  const end = options.from.getTime() + INTERVAL_HORIZON_MS;
  let previous: number | null = null;
  let shortest: number | null = null;
  for (let count = 0; count < INTERVAL_MAX_FIRINGS; count += 1) {
    let next: number;
    try {
      next = interval.next().toDate().getTime();
    } catch {
      break; // no further firings
    }
    if (next > end) break;
    if (previous !== null) {
      const gap = next - previous;
      if (shortest === null || gap < shortest) shortest = gap;
      if (options.stopBelowMs !== undefined && shortest < options.stopBelowMs) return shortest;
    }
    previous = next;
  }
  return shortest;
}

/**
 * Null when the cron expression keeps at least `minIntervalMinutes` between
 * firings, else a message saying why it does not.
 */
export function cronIntervalViolation(
  expression: string,
  timezone: string | null | undefined,
  minIntervalMinutes: number,
  from: Date,
): string | null {
  if (minIntervalMinutes <= 0) return null;
  const limitMs = minIntervalMinutes * 60_000;
  const shortest = shortestCronIntervalMs(expression, { timezone, from, stopBelowMs: limitMs });
  if (shortest === null || shortest >= limitMs) return null;
  const seconds = Math.round(shortest / 1000);
  const actual = seconds % 60 === 0 ? `${seconds / 60} minute(s)` : `${seconds} second(s)`;
  return `The schedule would fire ${actual} apart; this client allows at least ${minIntervalMinutes} minute(s) between firings`;
}
