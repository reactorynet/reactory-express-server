/**
 * Where the scheduler's schedules come from.
 *
 * The scheduler runs schedules from two stores side by side:
 *
 * - the **file store** (`FileScheduleStore`): platform schedules, one YAML file
 *   each in `$APP_DATA_ROOT/workflows/schedules`, watched and reloaded as a
 *   whole, with counters kept in memory. Unchanged behaviour.
 * - the **database store** (`MongoScheduleStore`): schedules in
 *   `reactory_workflow_schedules`, such as user-owned ones. Each is added,
 *   changed and removed on its own, and its counters are persisted.
 *
 * Every schedule the scheduler holds records which store it came from
 * (`IScheduledWorkflow.source`). The ids cannot collide: a database schedule's
 * id is `db:<document id>`, and the file store refuses any id with that prefix.
 */
import type { IScheduleConfig } from './Scheduler';

export type ScheduleSource = 'file' | 'database';

/** Prefix of every database schedule id. Reserved: no file schedule may use it. */
export const DATABASE_SCHEDULE_ID_PREFIX = 'db:';

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/** The scheduler id of a database schedule document. */
export function databaseScheduleId(documentId: unknown): string {
  return `${DATABASE_SCHEDULE_ID_PREFIX}${String(documentId).toLowerCase()}`;
}

/** Whether an id names a database schedule (whether or not it exists). */
export function isDatabaseScheduleId(scheduleId: unknown): boolean {
  return typeof scheduleId === 'string' && scheduleId.startsWith(DATABASE_SCHEDULE_ID_PREFIX);
}

/** The document id inside a database schedule id, or null when it is not one. */
export function documentIdOf(scheduleId: unknown): string | null {
  if (!isDatabaseScheduleId(scheduleId)) return null;
  const hex = (scheduleId as string).slice(DATABASE_SCHEDULE_ID_PREFIX.length);
  return OBJECT_ID_HEX.test(hex) ? hex.toLowerCase() : null;
}

/** Run counters. File schedules keep them in memory; database schedules persist them. */
export interface IScheduleCounters {
  lastRunAt?: Date | null;
  lastInstanceId?: string | null;
  runCount: number;
  errorCount: number;
  lastError?: { message: string; at: Date } | null;
}

/** A schedule as a store hands it to the scheduler. */
export interface IStoredSchedule {
  source: ScheduleSource;
  config: IScheduleConfig;
  /** Database schedules only: the owner's user id, as lower-case hex. Null for an unowned schedule. */
  ownerId?: string | null;
  /** Database schedules only. */
  clientId?: string | null;
  /** Database schedules only. */
  clientKey?: string | null;
  /** Database schedules only: the names of the secrets the properties refer to. */
  secretRefs?: string[];
  /** Database schedules only: why the system disabled it. A schedule with a reason does not run. */
  disabledReason?: string | null;
  /** Database schedules only: incremented by every configuration change. */
  revision?: number;
  /** Database schedules only: time of the last configuration change. */
  updatedAt?: Date;
  /** Database schedules only: set when the schedule was removed. */
  deletedAt?: Date | null;
  /** Database schedules only: persisted counters. */
  counters?: IScheduleCounters;
}

/** What happened when a schedule fired. */
export interface IScheduleRunOutcome {
  at: Date;
  instanceId?: string | null;
  error?: string | null;
}

/** What every store offers the scheduler. */
export interface IScheduleStore {
  readonly source: ScheduleSource;
  /** Whether a schedule id belongs to this store. */
  owns(scheduleId: string): boolean;
  /** Every schedule the scheduler should hold, removed ones excluded. */
  loadAll(): Promise<IStoredSchedule[]>;
  /**
   * Count a firing. Returns the counters after it when the store persists them,
   * or null when the scheduler keeps them in memory.
   */
  recordRunStarted(scheduleId: string, at: Date): Promise<IScheduleCounters | null>;
  /** Record how a firing ended. */
  recordRunFinished(scheduleId: string, outcome: IScheduleRunOutcome): Promise<void>;
}

/** The file store, as the scheduler uses it. */
export interface IFileScheduleStore extends IScheduleStore {
  readonly source: 'file';
  /** Make sure the schedule folder exists. */
  prepare(): Promise<void>;
  /** Call `onChange` on every change to a YAML file in the folder. Returns a function that stops watching. */
  watch(onChange: () => void): () => void;
  /** Write a schedule's file, replacing any file it had. */
  save(config: IScheduleConfig): void;
  /** Delete a schedule's file. */
  delete(scheduleId: string): void;
  /** Whether a configuration has the fields every schedule needs. */
  isValid(config: unknown): config is IScheduleConfig;
}

/** One sync pass's view of the database. */
export interface IScheduleChanges {
  /** Schedules whose configuration changed, removed ones included (with `deletedAt`). */
  schedules: IStoredSchedule[];
  /** Newest `updatedAt` among them; pass it back as `since` next time. */
  watermark: Date | null;
}

/** The database store, as the scheduler uses it. */
export interface IDatabaseScheduleStore extends IScheduleStore {
  readonly source: 'database';
  /** One schedule, removed ones included. Null when there is no such document. */
  get(scheduleId: string): Promise<IStoredSchedule | null>;
  /** Schedules whose configuration changed after `since` (all of them when `since` is null). */
  changedSince(since: Date | null): Promise<IScheduleChanges>;
  /** Disable a schedule on the system's behalf, with a reason. */
  disable(scheduleId: string, reason: string): Promise<IStoredSchedule | null>;
  /** Apply a partial configuration from the scheduler's own API. */
  updateConfig(scheduleId: string, updates: Partial<IScheduleConfig>): Promise<IStoredSchedule>;
  /** Remove (soft-delete) a schedule. */
  remove(scheduleId: string): Promise<void>;
}

export type ScheduleStoreErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_ID'
  | 'INVALID_SCHEDULE'
  | 'UNAVAILABLE';

export class ScheduleStoreError extends Error {
  readonly code: ScheduleStoreErrorCode;
  readonly errors: string[];

  constructor(code: ScheduleStoreErrorCode, message: string, errors: string[] = []) {
    super(message);
    this.name = 'ScheduleStoreError';
    this.code = code;
    this.errors = errors;
  }
}
