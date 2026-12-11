import mongoose from 'mongoose';

const { ObjectId, Mixed } = mongoose.Schema.Types;

/**
 * A workflow schedule kept in the database (WP-40, design decision D3).
 *
 * Platform schedules stay as YAML files in `$APP_DATA_ROOT/workflows/schedules`.
 * Schedules that belong to a user are stored here, in
 * `reactory_workflow_schedules`, and the scheduler runs both kinds side by side.
 *
 * The scheduler knows a database schedule by its id, `db:<_id as hex>`
 * (`databaseScheduleId` in `workflow/Scheduler/ScheduleStore.ts`). The file
 * store refuses any file schedule whose id starts with `db:`, so the two kinds
 * can never share an id.
 *
 * Two kinds of write, kept apart on purpose:
 *
 * - **Configuration** (everything a person sets): bumps `revision` and
 *   `updatedAt`. Every server's sync pass looks for documents whose `updatedAt`
 *   moved, and restarts only those schedules whose `revision` changed.
 * - **Counters** (`lastRunAt`, `lastInstanceId`, `runCount`, `errorCount`,
 *   `lastError`): written by whichever server ran the slot, without touching
 *   `revision` or `updatedAt`, so a run never makes other servers reload the
 *   schedule.
 *
 * Removal is a soft delete (`deletedAt`, which is a configuration write), so the
 * sync pass on other servers sees it.
 *
 * `MongoScheduleStore` (`workflow/Scheduler/`) is the only writer.
 */

export interface IWorkflowScheduleWorkflowRef {
  nameSpace: string;
  name: string;
  /** A pinned version. Null runs the newest registered version at each firing. */
  version?: string | null;
}

export interface IWorkflowScheduleTiming {
  cron: string;
  /** IANA zone name. Null means UTC. */
  timezone?: string | null;
  enabled: boolean;
}

export interface IWorkflowScheduleRunAs {
  email?: string | null;
  partnerKey?: string | null;
}

export interface IWorkflowScheduleRetry {
  attempts: number;
  /** Seconds. */
  delay: number;
}

export interface IWorkflowScheduleMonitoring {
  enabled: boolean;
  metrics: string[];
}

export interface IWorkflowScheduleError {
  message: string;
  at: Date;
}

export interface IWorkflowSchedule {
  name: string;
  description?: string | null;
  workflow: IWorkflowScheduleWorkflowRef;
  schedule: IWorkflowScheduleTiming;
  /** Merged into the workflow's start data at each firing. */
  properties: Record<string, unknown>;
  propertiesFormId?: string | null;
  /**
   * The user the schedule belongs to. A schedule with an owner always runs as
   * that owner, in its client, and cannot carry `runAs`.
   */
  ownerId?: mongoose.Types.ObjectId | null;
  clientId: mongoose.Types.ObjectId;
  clientKey: string;
  /**
   * Run-as override. Only on a schedule without an owner (one an administrator
   * keeps in the database instead of in a file).
   */
  runAs?: IWorkflowScheduleRunAs | null;
  retry?: IWorkflowScheduleRetry | null;
  /** Seconds. */
  timeout?: number | null;
  maxConcurrent?: number | null;
  monitoring?: IWorkflowScheduleMonitoring | null;
  /** Names of the secrets the properties refer to. Never values. */
  secretRefs: string[];

  // ── Counters, persisted across restarts ──
  lastRunAt?: Date | null;
  lastInstanceId?: string | null;
  runCount: number;
  errorCount: number;
  lastError?: IWorkflowScheduleError | null;

  /**
   * Set when the system disabled the schedule (for example because its owner
   * may no longer run the workflow). A schedule with a reason does not run,
   * whatever `schedule.enabled` says. Cleared when it is enabled again.
   */
  disabledReason?: string | null;

  /** Starts at 1; incremented by every configuration write. */
  revision: number;
  createdAt: Date;
  /** Time of the last configuration write. Counter writes leave it alone. */
  updatedAt: Date;
  updatedBy?: mongoose.Types.ObjectId | null;
  deletedAt?: Date | null;
}

export type IWorkflowScheduleDocument = mongoose.Document & IWorkflowSchedule;

const WorkflowRefSchema = new mongoose.Schema<IWorkflowScheduleWorkflowRef>(
  {
    nameSpace: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    version: { type: String, default: null, trim: true },
  },
  { _id: false },
);

const TimingSchema = new mongoose.Schema<IWorkflowScheduleTiming>(
  {
    cron: { type: String, required: true, trim: true },
    timezone: { type: String, default: null },
    enabled: { type: Boolean, required: true, default: true },
  },
  { _id: false },
);

const RunAsSchema = new mongoose.Schema<IWorkflowScheduleRunAs>(
  {
    email: { type: String, default: null },
    partnerKey: { type: String, default: null },
  },
  { _id: false },
);

const RetrySchema = new mongoose.Schema<IWorkflowScheduleRetry>(
  {
    attempts: { type: Number, required: true, min: 1 },
    delay: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const MonitoringSchema = new mongoose.Schema<IWorkflowScheduleMonitoring>(
  {
    enabled: { type: Boolean, default: false },
    metrics: { type: [String], default: [] },
  },
  { _id: false },
);

const ErrorSchema = new mongoose.Schema<IWorkflowScheduleError>(
  {
    message: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const WorkflowScheduleSchema = new mongoose.Schema<IWorkflowScheduleDocument>(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: null },
    workflow: { type: WorkflowRefSchema, required: true },
    schedule: { type: TimingSchema, required: true },
    properties: { type: Mixed, default: () => ({}) },
    propertiesFormId: { type: String, default: null },
    ownerId: { type: ObjectId, ref: 'User', default: null },
    clientId: { type: ObjectId, ref: 'ReactoryClient', required: true },
    clientKey: { type: String, required: true, trim: true },
    runAs: {
      type: RunAsSchema,
      default: null,
      validate: {
        validator(this: IWorkflowSchedule, value: IWorkflowScheduleRunAs | null) {
          // `this` is the document on save and validateSync; on update
          // validators it is the query, where the owner is not available.
          const owner = this && typeof this === 'object' ? (this as IWorkflowSchedule).ownerId : undefined;
          if (!owner) return true;
          return !value || (!value.email && !value.partnerKey);
        },
        message: 'A schedule with an owner runs as its owner and cannot name another user',
      },
    },
    retry: { type: RetrySchema, default: null },
    timeout: { type: Number, default: null, min: 0 },
    maxConcurrent: { type: Number, default: null, min: 1 },
    monitoring: { type: MonitoringSchema, default: null },
    secretRefs: { type: [String], default: [] },
    lastRunAt: { type: Date, default: null },
    lastInstanceId: { type: String, default: null },
    runCount: { type: Number, required: true, default: 0, min: 0 },
    errorCount: { type: Number, required: true, default: 0, min: 0 },
    lastError: { type: ErrorSchema, default: null },
    disabledReason: { type: String, default: null },
    revision: { type: Number, required: true, default: 1, min: 1 },
    createdAt: { type: Date, default: () => new Date() },
    updatedAt: { type: Date, default: () => new Date() },
    updatedBy: { type: ObjectId, ref: 'User', default: null },
    deletedAt: { type: Date, default: null },
  },
  // `properties` is free-form: keep empty objects so a schedule round-trips.
  { minimize: false },
);

// The sync pass: "what changed since my last pass", deleted documents included.
WorkflowScheduleSchema.index({ updatedAt: 1 });

// "My schedules".
WorkflowScheduleSchema.index({ ownerId: 1, deletedAt: 1 });

// Client-wide listing and per-client limits.
WorkflowScheduleSchema.index({ clientId: 1, deletedAt: 1 });

// Schedules of one workflow.
WorkflowScheduleSchema.index({ 'workflow.nameSpace': 1, 'workflow.name': 1 });

const WorkflowScheduleModel: mongoose.Model<IWorkflowScheduleDocument> =
  (mongoose.models.WorkflowSchedule as mongoose.Model<IWorkflowScheduleDocument>) ||
  mongoose.model<IWorkflowScheduleDocument>('WorkflowSchedule', WorkflowScheduleSchema, 'reactory_workflow_schedules');

export default WorkflowScheduleModel;
