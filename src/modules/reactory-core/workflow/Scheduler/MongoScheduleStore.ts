/**
 * Database schedules, in `reactory_workflow_schedules` (WP-40).
 *
 * The repository for the `WorkflowSchedule` model. It does no authorisation:
 * callers (the workflow service, WP-41) decide who may create or change a
 * schedule, and the scheduler's firing checks decide whether it may still run.
 *
 * Rules it enforces:
 *
 * - A schedule with an owner runs as that owner and cannot carry `runAs`.
 * - The owner and client never change after creation.
 * - The cron expression must be valid and the timezone an IANA zone name.
 * - Every configuration write bumps `revision` and `updatedAt`; counter writes
 *   touch neither, so a run never makes other servers reload the schedule.
 * - Removal is a soft delete, so other servers' sync passes see it.
 * - Writes are guarded by the revision they read, so two concurrent changes
 *   cannot silently overwrite each other.
 *
 * Operations fail fast with `UNAVAILABLE` when the model's connection is not
 * open, instead of waiting on Mongoose's command buffer.
 */
import mongoose from 'mongoose';
import cron from 'node-cron';
import WorkflowSchedule, {
  IWorkflowSchedule,
  IWorkflowScheduleMonitoring,
  IWorkflowScheduleRetry,
  IWorkflowScheduleRunAs,
} from '../../models/WorkflowSchedule';
import type { IScheduleConfig } from './Scheduler';
import { isValidTimezone, invalidTimezoneMessage } from './timezone';
import {
  IDatabaseScheduleStore,
  IScheduleChanges,
  IScheduleCounters,
  IScheduleRunOutcome,
  IStoredSchedule,
  ScheduleStoreError,
  databaseScheduleId,
  documentIdOf,
  isDatabaseScheduleId,
} from './ScheduleStore';

type Id = string | mongoose.Types.ObjectId;

/** What a caller supplies to create a schedule. */
export interface WorkflowScheduleInput {
  name: string;
  description?: string | null;
  workflow: { nameSpace: string; name: string; version?: string | null };
  schedule: { cron: string; timezone?: string | null; enabled?: boolean };
  properties?: Record<string, unknown> | null;
  propertiesFormId?: string | null;
  /** The owner. Omit only for a schedule the platform keeps in the database. */
  ownerId?: Id | null;
  clientId: Id;
  clientKey: string;
  /** Only on a schedule without an owner. */
  runAs?: IWorkflowScheduleRunAs | null;
  retry?: IWorkflowScheduleRetry | null;
  timeout?: number | null;
  maxConcurrent?: number | null;
  monitoring?: IWorkflowScheduleMonitoring | null;
  secretRefs?: string[] | null;
}

/** What a caller may change. The owner and client are fixed at creation. */
export type WorkflowScheduleChanges = Partial<
  Omit<WorkflowScheduleInput, 'ownerId' | 'clientId' | 'clientKey' | 'schedule' | 'workflow'>
> & {
  workflow?: Partial<WorkflowScheduleInput['workflow']>;
  schedule?: Partial<WorkflowScheduleInput['schedule']>;
};

export interface MongoScheduleStoreOptions {
  /** Defaults to the `WorkflowSchedule` model. */
  model?: any;
  /** Clock for createdAt, updatedAt and deletedAt. */
  now?: () => Date;
}

type Doc = IWorkflowSchedule & { _id: mongoose.Types.ObjectId };

/** How often a write retries after losing a race on the revision. */
const WRITE_ATTEMPTS = 3;

const CONNECTED = 1;

const isObjectId = (value: unknown): boolean =>
  value instanceof mongoose.Types.ObjectId ||
  (typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value));

const hexOf = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value).toLowerCase();

const optional = <T>(value: T | null | undefined): T | undefined =>
  value === null || value === undefined ? undefined : value;

/** `nameSpace.name@version`, or `nameSpace.name` when no version is pinned. */
export function scheduleWorkflowId(workflow: { nameSpace: string; name: string; version?: string | null }): string {
  const base = `${workflow.nameSpace}.${workflow.name}`;
  return workflow.version ? `${base}@${workflow.version}` : base;
}

/** Turn a document into what the scheduler holds. */
export function toStoredSchedule(doc: Doc): IStoredSchedule {
  const config: IScheduleConfig = {
    id: databaseScheduleId(doc._id),
    name: doc.name,
    workflow: {
      id: scheduleWorkflowId(doc.workflow),
      nameSpace: doc.workflow.nameSpace,
      name: doc.workflow.name,
    },
    schedule: {
      cron: doc.schedule.cron,
      enabled: doc.schedule.enabled !== false,
    },
  };
  if (doc.description) config.description = doc.description;
  if (doc.workflow.version) config.workflow.version = doc.workflow.version;
  if (doc.schedule.timezone) config.schedule.timezone = doc.schedule.timezone;
  config.properties = { ...(doc.properties || {}) };
  if (doc.propertiesFormId) config.propertiesFormId = doc.propertiesFormId;
  if (doc.runAs && (doc.runAs.email || doc.runAs.partnerKey)) {
    config.runAs = { email: optional(doc.runAs.email), partnerKey: optional(doc.runAs.partnerKey) };
  }
  if (doc.retry) config.retry = { attempts: doc.retry.attempts, delay: doc.retry.delay };
  if (doc.timeout !== null && doc.timeout !== undefined) config.timeout = doc.timeout;
  if (doc.maxConcurrent !== null && doc.maxConcurrent !== undefined) config.maxConcurrent = doc.maxConcurrent;
  if (doc.monitoring) config.monitoring = { enabled: !!doc.monitoring.enabled, metrics: [...(doc.monitoring.metrics || [])] };

  return {
    source: 'database',
    config,
    ownerId: hexOf(doc.ownerId),
    clientId: hexOf(doc.clientId),
    clientKey: doc.clientKey,
    secretRefs: [...(doc.secretRefs || [])],
    disabledReason: doc.disabledReason || null,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    deletedAt: doc.deletedAt || null,
    counters: {
      lastRunAt: doc.lastRunAt || null,
      lastInstanceId: doc.lastInstanceId || null,
      runCount: doc.runCount || 0,
      errorCount: doc.errorCount || 0,
      lastError: doc.lastError ? { message: doc.lastError.message, at: doc.lastError.at } : null,
    },
  };
}

export class MongoScheduleStore implements IDatabaseScheduleStore {
  readonly source = 'database' as const;

  private readonly model: any;

  private readonly now: () => Date;

  constructor(options: MongoScheduleStoreOptions = {}) {
    this.model = options.model || WorkflowSchedule;
    this.now = options.now || (() => new Date());
  }

  owns(scheduleId: string): boolean {
    return isDatabaseScheduleId(scheduleId);
  }

  // ── Reads ──────────────────────────────────────────────────────────────

  async get(scheduleId: string): Promise<IStoredSchedule | null> {
    const doc = await this.findById(this.objectIdOf(scheduleId));
    return doc ? toStoredSchedule(doc) : null;
  }

  async loadAll(): Promise<IStoredSchedule[]> {
    this.assertAvailable();
    const docs: Doc[] = await this.model.find({ deletedAt: null }).sort({ updatedAt: 1 }).lean();
    return docs.map(toStoredSchedule);
  }

  async changedSince(since: Date | null): Promise<IScheduleChanges> {
    this.assertAvailable();
    const filter = since ? { updatedAt: { $gt: since } } : {};
    const docs: Doc[] = await this.model.find(filter).sort({ updatedAt: 1 }).lean();
    let watermark: Date | null = null;
    for (const doc of docs) {
      if (doc.updatedAt && (!watermark || doc.updatedAt.getTime() > watermark.getTime())) {
        watermark = doc.updatedAt;
      }
    }
    return { schedules: docs.map(toStoredSchedule), watermark };
  }

  /** The owner's schedules, newest change first. */
  async listByOwner(ownerId: Id, options: { includeDeleted?: boolean } = {}): Promise<IStoredSchedule[]> {
    this.assertAvailable();
    if (!isObjectId(ownerId)) throw new ScheduleStoreError('INVALID_ID', `Not a user id: ${ownerId}`);
    const filter: Record<string, unknown> = { ownerId: new mongoose.Types.ObjectId(String(ownerId)) };
    if (!options.includeDeleted) filter.deletedAt = null;
    const docs: Doc[] = await this.model.find(filter).sort({ updatedAt: -1 }).lean();
    return docs.map(toStoredSchedule);
  }

  // ── Configuration writes ───────────────────────────────────────────────

  async create(input: WorkflowScheduleInput, actorId?: Id | null): Promise<IStoredSchedule> {
    this.assertAvailable();
    const errors: string[] = [];
    if (input.ownerId !== null && input.ownerId !== undefined && !isObjectId(input.ownerId)) {
      errors.push('ownerId must be a user id');
    }
    if (!isObjectId(input.clientId)) errors.push('clientId must be a client id');
    if (errors.length) throw new ScheduleStoreError('INVALID_SCHEDULE', errors.join('; '), errors);

    const at = this.now();
    const fields: Record<string, unknown> = {
      ...this.configurationFields(input),
      ownerId: input.ownerId ? new mongoose.Types.ObjectId(String(input.ownerId)) : null,
      clientId: new mongoose.Types.ObjectId(String(input.clientId)),
      clientKey: typeof input.clientKey === 'string' ? input.clientKey.trim() : input.clientKey,
      revision: 1,
      runCount: 0,
      errorCount: 0,
      createdAt: at,
      updatedAt: at,
      updatedBy: this.actor(actorId),
      deletedAt: null,
    };
    this.validate(fields);
    const created = await this.model.create(fields);
    return toStoredSchedule(created.toObject ? created.toObject() : created);
  }

  async update(scheduleId: string, changes: WorkflowScheduleChanges, actorId?: Id | null): Promise<IStoredSchedule> {
    return this.write(scheduleId, actorId, (current) => {
      const merged: WorkflowScheduleInput = {
        ...this.inputOf(current),
        ...changes,
        workflow: { ...current.workflow, ...(changes.workflow || {}) } as WorkflowScheduleInput['workflow'],
        schedule: { ...current.schedule, ...(changes.schedule || {}) } as WorkflowScheduleInput['schedule'],
      };
      const set = this.configurationFields(merged);
      // Enabling again clears the system's reason for disabling.
      if (changes.schedule?.enabled === true) set.disabledReason = null;
      return set;
    });
  }

  async setEnabled(scheduleId: string, enabled: boolean, actorId?: Id | null): Promise<IStoredSchedule> {
    return this.update(scheduleId, { schedule: { enabled } }, actorId);
  }

  async disable(scheduleId: string, reason: string): Promise<IStoredSchedule | null> {
    const text = String(reason || '').trim();
    if (!text) throw new ScheduleStoreError('INVALID_SCHEDULE', 'A reason is required to disable a schedule');
    try {
      return await this.write(scheduleId, null, (current) => ({
        schedule: { ...current.schedule, enabled: false },
        disabledReason: text,
      }));
    } catch (error) {
      if (error instanceof ScheduleStoreError && error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }

  async remove(scheduleId: string, actorId?: Id | null): Promise<void> {
    await this.write(scheduleId, actorId, () => ({ deletedAt: this.now() }));
  }

  /**
   * A partial `IScheduleConfig` from the scheduler's own update method, mapped
   * onto the fields a caller may change. Ids and counters are ignored.
   */
  async updateConfig(scheduleId: string, updates: Partial<IScheduleConfig>): Promise<IStoredSchedule> {
    const changes: WorkflowScheduleChanges = {};
    const copy = <K extends keyof WorkflowScheduleChanges>(key: K, value: WorkflowScheduleChanges[K] | undefined) => {
      if (value !== undefined) changes[key] = value;
    };
    copy('name', updates.name);
    copy('description', updates.description);
    copy('properties', updates.properties);
    copy('propertiesFormId', updates.propertiesFormId);
    copy('runAs', updates.runAs);
    copy('retry', updates.retry);
    copy('timeout', updates.timeout);
    copy('maxConcurrent', updates.maxConcurrent);
    copy('monitoring', updates.monitoring);
    if (updates.workflow) {
      const { nameSpace, name, version } = updates.workflow;
      const workflow: WorkflowScheduleChanges['workflow'] = {};
      if (nameSpace !== undefined) workflow.nameSpace = nameSpace;
      if (name !== undefined) workflow.name = name;
      if (version !== undefined) workflow.version = version;
      changes.workflow = workflow;
    }
    if (updates.schedule) changes.schedule = { ...updates.schedule };
    return this.update(scheduleId, changes);
  }

  // ── Counter writes (never touch revision or updatedAt) ─────────────────

  async recordRunStarted(scheduleId: string, at: Date): Promise<IScheduleCounters | null> {
    this.assertAvailable();
    const doc: Doc | null = await this.model
      .findOneAndUpdate(
        { _id: this.objectIdOf(scheduleId) },
        { $inc: { runCount: 1 }, $set: { lastRunAt: at } },
        { new: true },
      )
      .lean();
    if (!doc) throw new ScheduleStoreError('NOT_FOUND', `Schedule not found: ${scheduleId}`);
    return toStoredSchedule(doc).counters as IScheduleCounters;
  }

  async recordRunFinished(scheduleId: string, outcome: IScheduleRunOutcome): Promise<void> {
    this.assertAvailable();
    const update: Record<string, any> = {};
    if (outcome.instanceId) update.$set = { lastInstanceId: String(outcome.instanceId) };
    if (outcome.error) {
      update.$inc = { errorCount: 1 };
      update.$set = { ...(update.$set || {}), lastError: { message: String(outcome.error), at: outcome.at } };
    }
    if (!update.$set && !update.$inc) return;
    await this.model.findOneAndUpdate({ _id: this.objectIdOf(scheduleId) }, update, { new: true }).lean();
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /**
   * Read the live document, compute the fields to set, validate the result and
   * write it if nobody changed the document in between. Retries a lost race.
   */
  private async write(
    scheduleId: string,
    actorId: Id | null | undefined,
    change: (current: Doc) => Record<string, unknown>,
  ): Promise<IStoredSchedule> {
    const _id = this.objectIdOf(scheduleId);
    for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
      const current = await this.findById(_id);
      if (!current || current.deletedAt) throw new ScheduleStoreError('NOT_FOUND', `Schedule not found: ${scheduleId}`);
      const set: Record<string, unknown> = { ...change(current), updatedAt: this.now(), updatedBy: this.actor(actorId) };
      this.validate({ ...current, ...set });
      const updated: Doc | null = await this.model
        .findOneAndUpdate(
          { _id, revision: current.revision, deletedAt: null },
          { $set: set, $inc: { revision: 1 } },
          { new: true },
        )
        .lean();
      if (updated) return toStoredSchedule(updated);
    }
    throw new ScheduleStoreError('NOT_FOUND', `Schedule ${scheduleId} kept changing or was removed; not written`);
  }

  private async findById(_id: mongoose.Types.ObjectId): Promise<Doc | null> {
    this.assertAvailable();
    return this.model.findOne({ _id }).lean();
  }

  /** The fields a caller controls, normalised. */
  private configurationFields(input: WorkflowScheduleInput): Record<string, unknown> {
    const trimmed = (value: unknown) => (typeof value === 'string' ? value.trim() : value);
    const secretRefs = Array.isArray(input.secretRefs)
      ? [...new Set(input.secretRefs.map((name) => trimmed(name)).filter((name) => typeof name === 'string' && name))]
      : [];
    return {
      name: trimmed(input.name),
      description: input.description ?? null,
      workflow: {
        nameSpace: trimmed(input.workflow?.nameSpace),
        name: trimmed(input.workflow?.name),
        version: trimmed(input.workflow?.version) || null,
      },
      schedule: {
        cron: trimmed(input.schedule?.cron),
        timezone: input.schedule?.timezone ?? null,
        enabled: input.schedule?.enabled !== false,
      },
      properties: input.properties ? { ...input.properties } : {},
      propertiesFormId: input.propertiesFormId ?? null,
      runAs: input.runAs && (input.runAs.email || input.runAs.partnerKey) ? { ...input.runAs } : null,
      retry: input.retry ?? null,
      timeout: input.timeout ?? null,
      maxConcurrent: input.maxConcurrent ?? null,
      monitoring: input.monitoring ?? null,
      secretRefs,
    };
  }

  private inputOf(doc: Doc): WorkflowScheduleInput {
    return {
      name: doc.name,
      description: doc.description,
      workflow: { ...doc.workflow },
      schedule: { ...doc.schedule },
      properties: doc.properties,
      propertiesFormId: doc.propertiesFormId,
      ownerId: doc.ownerId,
      clientId: doc.clientId,
      clientKey: doc.clientKey,
      runAs: doc.runAs,
      retry: doc.retry,
      timeout: doc.timeout,
      maxConcurrent: doc.maxConcurrent,
      monitoring: doc.monitoring,
      secretRefs: doc.secretRefs,
    };
  }

  /** The store's own rules, then the model's. */
  private validate(fields: Record<string, any>): void {
    const errors: string[] = [];
    const cronExpression = fields.schedule?.cron;
    if (typeof cronExpression === 'string' && cronExpression && !cron.validate(cronExpression)) {
      errors.push(`Invalid cron expression: ${cronExpression}`);
    }
    const timezone = fields.schedule?.timezone;
    if (timezone !== null && timezone !== undefined && !isValidTimezone(timezone)) {
      errors.push(invalidTimezoneMessage(timezone));
    }
    if (fields.ownerId && fields.runAs && (fields.runAs.email || fields.runAs.partnerKey)) {
      errors.push('A schedule with an owner runs as its owner and cannot name another user');
    }
    const modelError = new WorkflowSchedule(fields).validateSync();
    if (modelError) {
      for (const detail of Object.values(modelError.errors || {})) {
        const message = (detail as Error).message;
        if (!errors.includes(message)) errors.push(message);
      }
    }
    if (errors.length) throw new ScheduleStoreError('INVALID_SCHEDULE', errors.join('; '), errors);
  }

  private objectIdOf(scheduleId: string): mongoose.Types.ObjectId {
    const hex = documentIdOf(scheduleId);
    if (!hex) throw new ScheduleStoreError('INVALID_ID', `Not a database schedule id: ${scheduleId}`);
    return new mongoose.Types.ObjectId(hex);
  }

  private actor(actorId: Id | null | undefined): mongoose.Types.ObjectId | null {
    return actorId && isObjectId(actorId) ? new mongoose.Types.ObjectId(String(actorId)) : null;
  }

  private assertAvailable(): void {
    const readyState = this.model?.db?.readyState;
    if (typeof readyState === 'number' && readyState !== CONNECTED) {
      throw new ScheduleStoreError('UNAVAILABLE', 'The schedule database is not connected');
    }
  }
}
