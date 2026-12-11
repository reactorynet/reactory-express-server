import os from 'os';
import path from 'path';
import cron from 'node-cron';
import logger from '../../../../logging';
import { WorkflowRunner } from '../WorkflowRunner/WorkflowRunner';
import type { IWorkflowRunOrigin } from '../WorkflowRunner/runStamp';
import type { WorkflowIdentity } from '../YamlFlow/execution/YamlFlowRuntime';
import { ReactoryAuditService } from '@reactory/server-modules/reactory-core/services/ReactoryAuditService';
import { SchedulerLockModel } from './SchedulerLock.model';
import { isValidTimezone, invalidTimezoneMessage } from './timezone';
import { FileScheduleStore } from './FileScheduleStore';
import { MongoScheduleStore, scheduleWorkflowId } from './MongoScheduleStore';
import {
  DATABASE_SCHEDULE_ID_PREFIX,
  IDatabaseScheduleStore,
  IFileScheduleStore,
  IScheduleStore,
  IStoredSchedule,
  ScheduleSource,
  isDatabaseScheduleId,
} from './ScheduleStore';
import {
  createScheduleFiringCheck,
  defaultFiringCheckDependencies,
  ScheduleFiringCheck,
  ScheduleFiringDecision,
} from './firingChecks';
import { createScheduleDisabledHandler, ScheduleDisabledHandler } from './scheduleNotices';

export { isValidTimezone, invalidTimezoneMessage };

/**
 * Stable identity string for this pod/process. Set REACTORY_POD_ID in the
 * deployment environment (e.g. the Pod name in Kubernetes) for a meaningful
 * value; falls back to hostname + PID so it is always unique.
 */
const POD_IDENTITY: string =
  process.env.REACTORY_POD_ID || `${os.hostname()}-${process.pid}`;

/**
 * How long a lock document lives in MongoDB before the TTL index removes it.
 * Must be comfortably longer than the worst-case workflow execution time so
 * the lock is not reclaimed while a workflow is still running.
 * Default: 10 minutes.  Override via REACTORY_SCHEDULE_LOCK_TTL_MS.
 */
const LOCK_TTL_MS: number =
  Number.parseInt(process.env.REACTORY_SCHEDULE_LOCK_TTL_MS || '600000', 10);

/** Default time between two passes of the database schedule sync. */
export const DEFAULT_SCHEDULE_SYNC_INTERVAL_MS = 30_000;

/**
 * Each incremental sync pass re-reads this far behind the newest change it has
 * seen. Changes are stamped with the writing server's clock, so this is how
 * much clock difference between servers the incremental pass tolerates; the
 * full pass below catches anything older.
 */
export const SCHEDULE_SYNC_OVERLAP_MS = 120_000;

/**
 * Every this many passes, the sync reads every live database schedule instead
 * of only recent changes, and drops any it holds that are gone (for example
 * removed directly in the database rather than through the store).
 */
export const SCHEDULE_SYNC_FULL_PASS_EVERY = 10;

/**
 * Milliseconds between database schedule sync passes, from
 * `REACTORY_SCHEDULE_SYNC_INTERVAL_MS`. `0` turns the periodic pass off (the
 * schedules are still loaded at start). A missing, non-numeric or negative
 * value means the default.
 */
export function scheduleSyncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.REACTORY_SCHEDULE_SYNC_INTERVAL_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SCHEDULE_SYNC_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_SCHEDULE_SYNC_INTERVAL_MS;
  return Math.floor(value);
}

// Import cron-parser using require to avoid TypeScript import issues
const CronParser = require('cron-parser');

export interface IScheduleConfig {
  id: string;
  name: string;
  description?: string;
  workflow: {
    id: string;
    version?: string;
    name?: string;
    nameSpace?: string;
  };
  schedule: {
    cron: string;
    timezone?: string;
    enabled?: boolean;
  };
  properties?: Record<string, any>;
  propertiesFormId?: string; // Optional form ID for UI to render properties.  
  /**
   * Execution identity for scheduled runs. The workflow (and every service /
   * tool it invokes) executes as this user account, so role-gated operations
   * and AI agent tools have a real user context.
   *
   * When omitted, the run defaults to the system account
   * (`SYSTEM_USER_EMAIL`). See WorkflowRunner.buildYamlWorkflowData.
   */
  runAs?: {
    /** Email of the user account to execute as. */
    email?: string;
    /** Optional tenant (ReactoryClient key) to execute against. */
    partnerKey?: string;
  };
  retry?: {
    attempts: number;
    delay: number; // in seconds
  };
  timeout?: number; // in seconds
  maxConcurrent?: number;
  monitoring?: { 
    enabled: boolean;
    metrics: string[];
  }
}

export interface IScheduledWorkflow {
  config: IScheduleConfig;
  task: any; // cron.ScheduledTask
  lastRun?: Date;
  nextRun?: Date;
  runCount: number;
  errorCount: number;
  isRunning: boolean;
  /** Which store the schedule came from. Decides where changes and counters go. */
  source: ScheduleSource;
  /** Database schedules: the owner's user id (hex), or null for an unowned one. */
  ownerId?: string | null;
  /** Database schedules: the client the schedule belongs to. */
  clientId?: string | null;
  clientKey?: string | null;
  /** Database schedules: names of the secrets the properties refer to. */
  secretRefs?: string[];
  /** Database schedules: why the system disabled it. */
  disabledReason?: string | null;
  /** Database schedules: the configuration revision this server applied. */
  revision?: number;
  lastInstanceId?: string | null;
  lastError?: { message: string; at: Date } | null;
}

export interface ISchedulerStats {
  totalSchedules: number;
  activeSchedules: number;
  totalRuns: number;
  totalErrors: number;
  lastRun?: Date;
}

/** What one database sync pass did. */
export interface IScheduleSyncResult {
  full: boolean;
  added: string[];
  updated: string[];
  removed: string[];
}

/** The slot lock's model, as the scheduler uses it. */
export interface ISchedulerLockModel {
  create(doc: {
    scheduleId: string;
    slotTime: Date;
    instanceId: string;
    acquiredAt: Date;
    expiresAt: Date;
  }): Promise<unknown>;
}

export interface WorkflowSchedulerOptions {
  /** Platform schedules. Defaults to the YAML folder under `$APP_DATA_ROOT`. */
  fileStore?: IFileScheduleStore;
  /** Database schedules. Defaults to the `WorkflowSchedule` collection; `null` turns them off. */
  databaseStore?: IDatabaseScheduleStore | null;
  /** Defaults to `SchedulerLock`. */
  lockModel?: ISchedulerLockModel;
  /** Defaults to `checkScheduleMayFire` (`firingChecks.ts`) with this scheduler's runner. */
  firingCheck?: ScheduleFiringCheck;
  /**
   * Called after a firing check made the scheduler disable a schedule. Defaults
   * to notifying the owner and recording an audit event (`scheduleNotices.ts`).
   */
  onScheduleDisabled?: ScheduleDisabledHandler;
  /** Defaults to `REACTORY_SCHEDULE_SYNC_INTERVAL_MS`. */
  syncIntervalMs?: number;
  /** Clock. Slots, run times and sync windows are taken from it. */
  now?: () => Date;
  /** Recorded on the slot locks this scheduler takes. Defaults to `REACTORY_POD_ID`, else host and PID. */
  podId?: string;
}

/** The start of one scheduled run. */
interface IScheduledStart {
  workflowId: string;
  version: string | undefined;
  identity: WorkflowIdentity | undefined;
  origin: IWorkflowRunOrigin;
}

const errorMessage = (error: unknown): string =>
  (error as Error)?.message ? String((error as Error).message) : String(error);

export class WorkflowScheduler {
  private workflowRunner: WorkflowRunner;
  private schedules: Map<string, IScheduledWorkflow> = new Map();
  private stats: ISchedulerStats = {
    totalSchedules: 0,
    activeSchedules: 0,
    totalRuns: 0,
    totalErrors: 0,
  };
  private _isInitialized: boolean = false;
  private scheduleDirectory: string;
  private stopWatching: (() => void) | null = null;
  private reloadDebounceTimer: NodeJS.Timeout | null = null;
  private auditService: ReactoryAuditService;
  private readonly fileStore: IFileScheduleStore;
  private readonly databaseStore: IDatabaseScheduleStore | null;
  private readonly lockModel: ISchedulerLockModel;
  private readonly firingCheck: ScheduleFiringCheck;
  private readonly onScheduleDisabled: ScheduleDisabledHandler;
  private readonly syncIntervalMs: number;
  private readonly now: () => Date;
  private readonly podId: string;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<IScheduleSyncResult> | null = null;
  /** Newest configuration change seen in the database. */
  private syncWatermark: Date | null = null;
  /** Whether a full database pass has succeeded since start. */
  private databaseLoaded = false;
  private syncPasses = 0;

  constructor(workflowRunner: WorkflowRunner, options: WorkflowSchedulerOptions = {}) {
    this.workflowRunner = workflowRunner;
    this.scheduleDirectory = path.join(process.env.APP_DATA_ROOT || './data', 'workflows', 'schedules');
    this.auditService = new ReactoryAuditService({}, workflowRunner.context);
    this.fileStore = options.fileStore || new FileScheduleStore(this.scheduleDirectory);
    this.databaseStore = options.databaseStore === undefined ? new MongoScheduleStore() : options.databaseStore;
    this.lockModel = options.lockModel || SchedulerLockModel;
    this.firingCheck = options.firingCheck || createScheduleFiringCheck(defaultFiringCheckDependencies(workflowRunner));
    this.onScheduleDisabled = options.onScheduleDisabled || createScheduleDisabledHandler({ audit: this.auditService as any });
    this.syncIntervalMs = options.syncIntervalMs ?? scheduleSyncIntervalMs();
    this.now = options.now || (() => new Date());
    this.podId = options.podId || POD_IDENTITY;
  }

  /**
   * Initialize the scheduler
   */
  public async initialize(): Promise<void> {
    if (this._isInitialized) {
      logger.warn('WorkflowScheduler already initialized');
      return;
    }

    try {
      logger.info('Initializing WorkflowScheduler');

      // Ensure the schedule directory exists
      await this.fileStore.prepare();

      // Setup the schedule directory watcher
      this.setupScheduleDirectoryWatcher();

      // Load all schedule configurations
      await this.loadSchedules();

      // Start all enabled schedules
      await this.startSchedules('file');

      // Database schedules. A database that cannot be reached does not stop
      // the file schedules: the sync pass keeps trying.
      await this.syncDatabaseSchedules({ full: true }).catch((error) =>
        logger.warn(`Database schedules not loaded at start; the sync pass will retry (${errorMessage(error)})`),
      );

      this._isInitialized = true;
      this.scheduleNextSync();
      logger.info(`WorkflowScheduler initialized with ${this.schedules.size} schedules`);
    } catch (error) {
      logger.error('Failed to initialize WorkflowScheduler', error);
      throw error;
    }
  }

  private setupScheduleDirectoryWatcher(): void {
    if (this.stopWatching) {
      this.stopWatching();
      this.stopWatching = null;
    }
    this.stopWatching = this.fileStore.watch(() => this.debouncedReload());
  }

  private debouncedReload(): void {
    if (this.reloadDebounceTimer) {
      clearTimeout(this.reloadDebounceTimer);
    }

    this.reloadDebounceTimer = setTimeout(() => {
      this.reloadSchedules().catch(err => logger.error('Error reloading schedules from watcher', err));
    }, 1000); // 1 second debounce
  }

  /**
   * Load all file schedule configurations
   */
  private async loadSchedules(): Promise<void> {
    try {
      const stored = await this.fileStore.loadAll();
      let loaded = 0;
      for (const schedule of stored) {
        if (this.addSchedule(schedule)) loaded++;
      }

      logger.info(`Loaded ${loaded} schedule configurations`);
    } catch (error) {
      logger.error('Failed to load schedules', error);
      throw error;
    }
  }

  /**
   * Add a schedule to the scheduler. Returns whether it was added.
   */
  private addSchedule(stored: IStoredSchedule): boolean {
    const { config } = stored;
    try {
      const holder = this.schedules.get(config.id);
      if (holder && holder.source !== stored.source) {
        logger.error(`Schedule id ${config.id} is already held by the ${holder.source} store; not added`);
        return false;
      }

      // Validate cron expression
      if (!cron.validate(config.schedule.cron)) {
        logger.error(`Invalid cron expression for schedule ${config.id}: ${config.schedule.cron}`);
        return false;
      }

      const scheduledWorkflow: IScheduledWorkflow = {
        config,
        task: null as any, // Will be set when starting
        runCount: 0,
        errorCount: 0,
        isRunning: false,
        source: stored.source,
      };
      if (stored.source === 'database') {
        this.copyDatabaseFields(scheduledWorkflow, stored);
      }

      this.schedules.set(config.id, scheduledWorkflow);
      logger.debug(`Added schedule: ${config.id} (${config.name})`);
      return true;
    } catch (error) {
      logger.error(`Failed to add schedule ${config.id}`, error);
      return false;
    }
  }

  /** Copy what the database holds about a schedule onto the scheduler's entry. */
  private copyDatabaseFields(target: IScheduledWorkflow, stored: IStoredSchedule): void {
    target.config = stored.config;
    target.ownerId = stored.ownerId ?? null;
    target.clientId = stored.clientId ?? null;
    target.clientKey = stored.clientKey ?? null;
    target.secretRefs = [...(stored.secretRefs || [])];
    target.disabledReason = stored.disabledReason ?? null;
    target.revision = stored.revision;
    this.copyCounters(target, stored);
  }

  private copyCounters(target: IScheduledWorkflow, stored: IStoredSchedule): void {
    const counters = stored.counters;
    if (!counters) return;
    target.runCount = counters.runCount;
    target.errorCount = counters.errorCount;
    target.lastRun = counters.lastRunAt || undefined;
    target.lastInstanceId = counters.lastInstanceId ?? null;
    target.lastError = counters.lastError ?? null;
  }

  /**
   * Create a new file schedule, persist it to YAML, add to in-memory map, and optionally start it.
   *
   * Database schedules are created through the schedule store (`MongoScheduleStore`)
   * and picked up with `refreshDatabaseSchedule` or the sync pass.
   * @param config - The schedule configuration
   * @returns The created IScheduledWorkflow
   */
  public async createSchedule(config: IScheduleConfig): Promise<IScheduledWorkflow> {
    if (this.schedules.has(config.id)) {
      throw new Error(`Schedule with ID '${config.id}' already exists`);
    }

    if (!this.fileStore.isValid(config)) {
      throw new Error('Invalid schedule configuration: id, name, workflow.id, and schedule.cron are required');
    }

    if (isDatabaseScheduleId(config.id)) {
      throw new Error(
        `Invalid schedule id '${config.id}': ids starting with '${DATABASE_SCHEDULE_ID_PREFIX}' are reserved for database schedules`,
      );
    }

    if (!cron.validate(config.schedule.cron)) {
      throw new Error(`Invalid cron expression: ${config.schedule.cron}`);
    }

    // Reject a non-IANA timezone at the point the operator sets it, with a message
    // that names an IANA equivalent. Offsets ICU 78 newly accepts would otherwise be
    // persisted as legal; forms node-cron still cannot resolve ('UTC+2',
    // 'GMT+02:00') would otherwise throw inside startSchedule and leave the schedule
    // persisted and displayed as ENABLED with no cron task.
    if (config.schedule.timezone && !isValidTimezone(config.schedule.timezone)) {
      throw new Error(invalidTimezoneMessage(config.schedule.timezone));
    }

    // Persist to disk
    this.fileStore.save(config);

    // Add to in-memory map
    this.addSchedule({ source: 'file', config });

    // Start if enabled
    if (config.schedule.enabled !== false) {
      await this.startSchedule(config.id);
    }

    const scheduled = this.schedules.get(config.id);
    if (!scheduled) {
      throw new Error('Failed to create schedule');
    }

    logger.info(`Created schedule: ${config.id} (${config.name})`);
    return scheduled;
  }

  /**
   * Update an existing schedule's configuration, persist changes to its store,
   * and restart the schedule if it was running.
   *
   * A file schedule is rewritten to its YAML file. A database schedule is
   * changed through the database store (which keeps its owner and client and
   * refuses `runAs` on an owned schedule), then re-applied on its own.
   * @param scheduleId - The ID of the schedule to update
   * @param updates - Partial schedule config updates
   * @returns The updated IScheduledWorkflow
   */
  public async updateScheduleConfig(scheduleId: string, updates: Partial<IScheduleConfig>): Promise<IScheduledWorkflow> {
    const existing = this.schedules.get(scheduleId);
    if (!existing) {
      throw new Error(`Schedule not found: ${scheduleId}`);
    }

    if (existing.source === 'database') {
      const stored = await this.requireDatabaseStore().updateConfig(scheduleId, updates);
      await this.applyDatabaseSchedule(stored);
      const updated = this.schedules.get(scheduleId);
      if (!updated) throw new Error(`Schedule ${scheduleId} could not be applied after the update`);
      logger.info(`Updated schedule: ${scheduleId}`);
      return updated;
    }

    // Merge updates into existing config (deep merge for nested objects)
    const updatedConfig: IScheduleConfig = {
      ...existing.config,
      ...updates,
      workflow: {
        ...existing.config.workflow,
        ...(updates.workflow || {}),
      },
      schedule: {
        ...existing.config.schedule,
        ...(updates.schedule || {}),
      },
    };

    // Preserve the original ID
    updatedConfig.id = scheduleId;

    if (!this.fileStore.isValid(updatedConfig)) {
      throw new Error('Updated configuration is invalid');
    }

    if (!cron.validate(updatedConfig.schedule.cron)) {
      throw new Error(`Invalid cron expression: ${updatedConfig.schedule.cron}`);
    }

    if (updatedConfig.schedule.timezone && !isValidTimezone(updatedConfig.schedule.timezone)) {
      throw new Error(invalidTimezoneMessage(updatedConfig.schedule.timezone));
    }

    // Stop the current schedule if running
    const wasRunning = existing.task != null;
    if (wasRunning) {
      await this.stopSchedule(scheduleId);
    }

    // Persist updated config to disk
    this.fileStore.save(updatedConfig);

    // Update in-memory
    existing.config = updatedConfig;

    // Restart if it was running or if enabled
    if (wasRunning || updatedConfig.schedule.enabled !== false) {
      await this.startSchedule(scheduleId);
    }

    logger.info(`Updated schedule: ${scheduleId}`);
    return existing;
  }

  /**
   * Remove a schedule completely — stop it, remove from memory, and delete it
   * from its store (the YAML file, or a soft delete of the database document).
   * @param scheduleId - The ID of the schedule to remove
   */
  public async removeSchedule(scheduleId: string): Promise<void> {
    const existing = this.schedules.get(scheduleId);
    if (!existing) {
      throw new Error(`Schedule not found: ${scheduleId}`);
    }

    if (existing.source === 'database') {
      await this.requireDatabaseStore().remove(scheduleId);
    }

    // Stop if running
    if (existing.task) {
      await this.stopSchedule(scheduleId);
    }

    // Remove from in-memory map
    this.schedules.delete(scheduleId);

    // Delete the YAML file
    if (existing.source === 'file') {
      this.fileStore.delete(scheduleId);
    }

    logger.info(`Removed schedule: ${scheduleId}`);
  }

  /**
   * Start all enabled schedules of one store
   */
  private async startSchedules(source: ScheduleSource): Promise<void> {
    for (const [id, scheduledWorkflow] of this.schedules) {
      if (scheduledWorkflow.source !== source) continue;
      try {
        if (this.isRunnable(scheduledWorkflow)) {
          await this.startSchedule(id);
        }
      } catch (error) {
        logger.error(`Failed to start schedule ${id}`, error);
      }
    }
  }

  /** Enabled, and not disabled by the system. */
  private isRunnable(scheduledWorkflow: IScheduledWorkflow): boolean {
    return scheduledWorkflow.config.schedule.enabled !== false && !scheduledWorkflow.disabledReason;
  }

  /**
   * Start a specific schedule
   */
  public async startSchedule(scheduleId: string): Promise<void> {
    const scheduledWorkflow = this.schedules.get(scheduleId);
    if (!scheduledWorkflow) {
      throw new Error(`Schedule not found: ${scheduleId}`);
    }

    try {
      const { config } = scheduledWorkflow;

      if (scheduledWorkflow.disabledReason) {
        throw new Error(`Schedule ${scheduleId} was disabled by the system: ${scheduledWorkflow.disabledReason}`);
      }

      // Defensive: a schedule loaded from a hand-edited YAML file never went
      // through createSchedule. Fail with an actionable message instead of the
      // raw RangeError, and do not leave the schedule looking ENABLED.
      if (config.schedule.timezone && !isValidTimezone(config.schedule.timezone)) {
        throw new Error(invalidTimezoneMessage(config.schedule.timezone));
      }

      // Starting a schedule that already has a task replaces the task, so a
      // schedule never fires twice per slot from one process.
      if (scheduledWorkflow.task) {
        scheduledWorkflow.task.stop();
        scheduledWorkflow.task.destroy();
        scheduledWorkflow.task = null as any;
      }

      // Create the cron task
      const task = cron.schedule(
        config.schedule.cron,
        async () => {
          await this.executeScheduledWorkflow(scheduleId);
        },
        {
          timezone: config.schedule.timezone || 'UTC',
        }
      );

      scheduledWorkflow.task = task;
      scheduledWorkflow.nextRun = this.getNextRun(config.schedule.cron, config.schedule.timezone);

      // Start the task
      task.start();

      logger.info(`Started schedule: ${config.id} (${config.name}) - Next run: ${scheduledWorkflow.nextRun}`);
    } catch (error) {
      logger.error(`Failed to start schedule ${scheduleId}`, error);
      throw error;
    }
  }

  /**
   * Stop a specific schedule
   */
  public async stopSchedule(scheduleId: string): Promise<void> {
    const scheduledWorkflow = this.schedules.get(scheduleId);
    if (!scheduledWorkflow) {
      throw new Error(`Schedule not found: ${scheduleId}`);
    }

    try {
      if (scheduledWorkflow.task) {
        scheduledWorkflow.task.stop();
        scheduledWorkflow.task.destroy();
        scheduledWorkflow.task = null as any;
      }

      logger.info(`Stopped schedule: ${scheduleId}`);
    } catch (error) {
      logger.error(`Failed to stop schedule ${scheduleId}`, error);
      throw error;
    }
  }

  /**
   * Execute a scheduled workflow
   */
  private async executeScheduledWorkflow(scheduleId: string): Promise<void> {
    const scheduledWorkflow = this.schedules.get(scheduleId);
    if (!scheduledWorkflow) {
      logger.error(`Schedule not found during execution: ${scheduleId}`);
      return;
    }

    const { config } = scheduledWorkflow;

    // ── In-process guard (fast path — no DB round-trip needed within one pod) ──
    if (scheduledWorkflow.isRunning && config.maxConcurrent === 1) {
      logger.warn(`Schedule ${scheduleId} is already running in this process, skipping execution`);
      return;
    }

    // ── Distributed guard — acquire a MongoDB lock for this (schedule, slot) ──
    // Only one pod across the entire cluster can create the lock document.
    // All others receive a duplicate-key error and skip. This holds for file and
    // database schedules alike.
    const slot = this.slotTimeForNow();
    let lockAcquired = false;
    try {
      lockAcquired = await this.acquireScheduleLock(scheduleId, slot);
    } catch (error) {
      // The database could not be asked. Without the lock no pod may run the
      // slot, so it is skipped rather than risk running it twice.
      logger.error(`Schedule ${scheduleId} slot ${slot.toISOString()} skipped: the slot lock could not be taken`, error);
      return;
    }
    if (!lockAcquired) {
      logger.debug(
        `Schedule ${scheduleId} slot ${slot.toISOString()} already claimed by another pod — skipping`
      );
      return;
    }

    // ── Firing-time checks (see firingChecks.ts) ──
    // After the lock, so one pod checks and one pod acts on a refusal; before
    // the run is counted, so a refused firing leaves the counters alone.
    const decision = await this.checkFiring(scheduledWorkflow, slot);
    if (decision.allow === false) {
      await this.refuseFiring(scheduledWorkflow, decision as Extract<ScheduleFiringDecision, { allow: false }>);
      return;
    }

    const store = this.storeOf(scheduledWorkflow);
    let startedAt: Date = this.now();
    try {
      scheduledWorkflow.isRunning = true;
      startedAt = this.now();
      scheduledWorkflow.lastRun = startedAt;
      await this.countRunStart(scheduledWorkflow, store, startedAt);

      logger.info(`Executing scheduled workflow: ${config.id} (${config.name})`);

      // Prepare workflow data
      const workflowData = {
        ...config.properties,
        scheduledAt: startedAt.toISOString(),
        scheduleId: config.id,
        runCount: scheduledWorkflow.runCount,
        nameSpace: config.workflow.nameSpace,
      };

      const start = this.resolveStart(scheduledWorkflow);
      logger.debug(
        `Schedule ${config.id} executing ${start.workflowId} as: ` +
          `${start.identity?.userId || start.identity?.userEmail || '(system context)'}`
      );

      // Execute the workflow with retry logic
      const result = await this.executeWorkflowWithRetry(
        start.workflowId,
        start.version,
        workflowData,
        config.retry,
        start.identity,
        start.origin,
      );
      const instanceId = typeof result === 'string' ? result : (result?.id ? String(result.id) : null);
      scheduledWorkflow.lastInstanceId = instanceId;

      // Update next run time
      scheduledWorkflow.nextRun = this.getNextRun(config.schedule.cron, config.schedule.timezone);

      this.stats.totalRuns++;
      logger.info(`Successfully executed scheduled workflow: ${config.id}`);
      await this.recordRunFinished(scheduledWorkflow, store, { at: startedAt, instanceId });
    } catch (error) {
      scheduledWorkflow.errorCount++;
      scheduledWorkflow.lastError = { message: errorMessage(error), at: startedAt };
      this.stats.totalErrors++;
      logger.error(`Failed to execute scheduled workflow: ${config.id}`, error);
      await this.recordRunFinished(scheduledWorkflow, store, { at: startedAt, error: errorMessage(error) });
    } finally {
      scheduledWorkflow.isRunning = false;
    }
  }

  /**
   * What a firing starts: which workflow, as whom, and from where.
   *
   * - **File schedules**, unchanged: the workflow id and version from the file,
   *   run as `runAs.email`, else `SYSTEM_USER_EMAIL`, else the system context.
   * - **Database schedules with an owner**: run as the owner (by user id) in the
   *   schedule's client. There is no way to name another user.
   * - **Database schedules without an owner**: as file schedules, in the
   *   schedule's client unless `runAs.partnerKey` names another.
   *
   * A database schedule names its workflow by namespace and name; it runs the
   * newest registered version unless it pins one.
   *
   * Every scheduled start states its origin, the schedule id, instead of leaving
   * the runner to infer it from the start data.
   */
  private resolveStart(scheduledWorkflow: IScheduledWorkflow): IScheduledStart {
    const { config } = scheduledWorkflow;
    const origin: IWorkflowRunOrigin = { kind: 'schedule', scheduleId: config.id };

    if (scheduledWorkflow.source === 'file') {
      return {
        workflowId: config.workflow.id,
        version: config.workflow.version,
        identity: this.runAsIdentity(config),
        origin,
      };
    }

    const nameSpace = config.workflow.nameSpace || '';
    const name = config.workflow.name || '';
    const pinned = config.workflow.version || undefined;
    const registered = this.workflowRunner.getWorkflowByName(nameSpace, name, pinned);
    if (!registered) {
      throw new Error(
        `Workflow ${scheduleWorkflowId({ nameSpace, name, version: pinned })} is not registered`,
      );
    }
    const identity: WorkflowIdentity | undefined = scheduledWorkflow.ownerId
      ? { userId: scheduledWorkflow.ownerId, partnerKey: scheduledWorkflow.clientKey || undefined }
      : this.runAsIdentity(config, scheduledWorkflow.clientKey || undefined);
    return {
      workflowId: `${registered.nameSpace}.${registered.name}@${registered.version}`,
      version: registered.version,
      identity,
      origin,
    };
  }

  /**
   * The identity of a schedule without an owner. Scheduled runs default to the
   * system account so role-gated service calls and AI agent tools have a real
   * user context; a schedule may override this with `runAs.email`.
   */
  private runAsIdentity(config: IScheduleConfig, defaultPartnerKey?: string): WorkflowIdentity | undefined {
    const runAsEmail = config.runAs?.email || process.env.SYSTEM_USER_EMAIL;
    const partnerKey = config.runAs?.partnerKey || defaultPartnerKey;
    return runAsEmail || partnerKey ? { userEmail: runAsEmail, partnerKey } : undefined;
  }

  private storeOf(scheduledWorkflow: IScheduledWorkflow): IScheduleStore | null {
    return scheduledWorkflow.source === 'database' ? this.databaseStore : this.fileStore;
  }

  /**
   * Count a firing: in memory for a file schedule, in the database for a
   * database schedule (so counters survive restarts and agree across servers).
   * If the database write fails the run still goes ahead, counted in memory.
   */
  private async countRunStart(scheduledWorkflow: IScheduledWorkflow, store: IScheduleStore | null, at: Date): Promise<void> {
    if (store && scheduledWorkflow.source === 'database') {
      try {
        const counters = await store.recordRunStarted(scheduledWorkflow.config.id, at);
        if (counters) {
          scheduledWorkflow.runCount = counters.runCount;
          scheduledWorkflow.errorCount = counters.errorCount;
          return;
        }
      } catch (error) {
        logger.warn(`Schedule ${scheduledWorkflow.config.id}: run counter not persisted (${errorMessage(error)})`);
      }
    }
    scheduledWorkflow.runCount++;
  }

  private async recordRunFinished(
    scheduledWorkflow: IScheduledWorkflow,
    store: IScheduleStore | null,
    outcome: { at: Date; instanceId?: string | null; error?: string | null },
  ): Promise<void> {
    if (!store || scheduledWorkflow.source !== 'database') return;
    try {
      await store.recordRunFinished(scheduledWorkflow.config.id, outcome);
    } catch (error) {
      logger.warn(`Schedule ${scheduledWorkflow.config.id}: run outcome not persisted (${errorMessage(error)})`);
    }
  }

  /** Run the firing-time check. A check that fails skips this firing; it does not disable. */
  private async checkFiring(scheduledWorkflow: IScheduledWorkflow, slot: Date): Promise<ScheduleFiringDecision> {
    const { config } = scheduledWorkflow;
    try {
      return await this.firingCheck({
        scheduleId: config.id,
        source: scheduledWorkflow.source,
        ownerId: scheduledWorkflow.ownerId ?? null,
        clientId: scheduledWorkflow.clientId ?? null,
        clientKey: scheduledWorkflow.clientKey ?? null,
        workflow: {
          nameSpace: config.workflow.nameSpace,
          name: config.workflow.name,
          version: config.workflow.version,
        },
        slot,
        lastRunAt: scheduledWorkflow.lastRun ?? null,
        maxConcurrent: config.maxConcurrent ?? null,
        isRunning: scheduledWorkflow.isRunning,
      });
    } catch (error) {
      logger.error(`Schedule ${config.id}: firing check failed; slot ${slot.toISOString()} skipped`, error);
      return { allow: false, reason: `Firing check failed: ${errorMessage(error)}`, disable: false };
    }
  }

  /** A refused firing: nothing runs; a database schedule may be disabled with the reason. */
  private async refuseFiring(
    scheduledWorkflow: IScheduledWorkflow,
    decision: Extract<ScheduleFiringDecision, { allow: false }>,
  ): Promise<void> {
    const scheduleId = scheduledWorkflow.config.id;
    logger.warn(`Schedule ${scheduleId} did not fire: ${decision.reason}`);
    if (!decision.disable || scheduledWorkflow.source !== 'database' || !this.databaseStore) return;
    try {
      const stored = await this.databaseStore.disable(scheduleId, decision.reason);
      if (stored) {
        await this.applyDatabaseSchedule(stored);
      } else {
        await this.dropSchedule(scheduleId);
      }
      logger.warn(`Schedule ${scheduleId} disabled: ${decision.reason}`);
      if (stored) {
        await this.onScheduleDisabled({
          scheduleId,
          scheduleName: stored.config.name,
          ownerId: stored.ownerId ?? null,
          clientId: stored.clientId ?? null,
          clientKey: stored.clientKey ?? null,
          workflowId: stored.config.workflow.id,
          reason: decision.reason,
          at: this.now(),
        }).catch((error) => logger.error(`Schedule ${scheduleId}: the disable notice failed`, error));
      }
    } catch (error) {
      // Not persisted: stop it here at least, and leave the record as it is.
      scheduledWorkflow.disabledReason = decision.reason;
      await this.stopSchedule(scheduleId).catch(() => undefined);
      logger.error(`Schedule ${scheduleId} stopped on this server but not disabled in the database`, error);
    }
  }

  /**
   * Execute workflow with retry logic
   */
  private async executeWorkflowWithRetry(
    workflowId: string,
    version: string | undefined,
    data: any,
    retryConfig?: { attempts: number; delay: number },
    identity?: WorkflowIdentity,
    origin?: IWorkflowRunOrigin,
  ): Promise<any> {
    const maxAttempts = retryConfig?.attempts || 1;
    const delaySeconds = retryConfig?.delay || 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.workflowRunner.startWorkflow(workflowId, version as string, data, undefined, identity, origin);
      } catch (error) {
        if (attempt === maxAttempts) {
          throw error; // Last attempt failed
        }

        logger.warn(`Workflow execution failed (attempt ${attempt}/${maxAttempts}), retrying in ${delaySeconds}s`, error);

        if (delaySeconds > 0) {
          await new Promise(resolve => setTimeout(resolve, delaySeconds * 1000));
        }
      }
    }
    return undefined;
  }

  /**
   * Return the current wall-clock time truncated to the minute.
   *
   * All pods racing on the same cron tick derive an identical slot value,
   * which is what makes the compound unique index (scheduleId, slotTime)
   * act as a single serialisation point across the cluster.
   */
  private slotTimeForNow(): Date {
    const slot = new Date(this.now().getTime());
    slot.setSeconds(0, 0);
    return slot;
  }

  /**
   * Attempt to insert a lock document for (scheduleId, slotTime).
   *
   * Returns `true` when this pod wins the race (insert succeeds).
   * Returns `false` when another pod already holds the lock (duplicate-key
   * error, code 11000).
   * Re-throws any other unexpected database errors so the caller can log them.
   */
  private async acquireScheduleLock(
    scheduleId: string,
    slotTime: Date
  ): Promise<boolean> {
    try {
      await this.lockModel.create({
        scheduleId,
        slotTime,
        instanceId: this.podId,
        acquiredAt: new Date(),
        expiresAt: new Date(Date.now() + LOCK_TTL_MS),
      });
      logger.debug(
        `Acquired schedule lock: ${scheduleId} slot=${slotTime.toISOString()} pod=${this.podId}`
      );
      return true;
    } catch (err: any) {
      if (err?.code === 11000) {
        // Expected: another pod inserted first
        return false;
      }
      // Unexpected DB error — propagate so the caller can decide
      logger.error(`Failed to acquire schedule lock for ${scheduleId}`, err);
      throw err;
    }
  }

  /**
   * Get the next run time for a cron expression
   */
  private getNextRun(cronExpression: string, timezone?: string): Date {
    try {
      // Parse the cron expression
      const interval = CronParser.default.parse(cronExpression, {
        tz: timezone || 'UTC'
      });

      // Get the next run time
      const nextRun = interval.next().toDate();

      logger.debug(`Calculated next run for cron '${cronExpression}' (${timezone || 'UTC'}): ${nextRun.toISOString()}`);

      return nextRun;
    } catch (error) {
      logger.error(`Failed to calculate next run time for cron: ${cronExpression}`, error);

      // Fallback: return current time + 1 hour as a safe default
      const fallbackTime = new Date();
      fallbackTime.setHours(fallbackTime.getHours() + 1);

      logger.warn(`Using fallback time for cron '${cronExpression}': ${fallbackTime.toISOString()}`);
      return fallbackTime;
    }
  }

  /**
   * Reload the file schedules: stop and drop every file schedule, then load and
   * start them again from the folder. Database schedules are not touched.
   */
  public async reloadSchedules(): Promise<void> {
    try {
      logger.info('Reloading schedules');

      // Stop all current file schedules
      const fileIds = [...this.schedules.values()]
        .filter((scheduled) => scheduled.source === 'file')
        .map((scheduled) => scheduled.config.id);
      for (const id of fileIds) {
        await this.stopSchedule(id);
      }

      // Clear current file schedules
      for (const id of fileIds) {
        this.schedules.delete(id);
      }

      // Reload from files
      await this.loadSchedules();
      await this.startSchedules('file');

      logger.info(`Reloaded ${this.countBySource('file')} schedules`);
    } catch (error) {
      logger.error('Failed to reload schedules', error);
      throw error;
    }
  }

  // ── Database schedules ──────────────────────────────────────────────────

  /**
   * Re-read one database schedule and apply it on this server at once: add,
   * restart with its new configuration, stop, or drop it. No other schedule is
   * touched. Other servers apply the same change at their next sync pass.
   * Returns the schedule as this server now holds it, or undefined when it is
   * gone or cannot run here.
   */
  public async refreshDatabaseSchedule(scheduleId: string): Promise<IScheduledWorkflow | undefined> {
    const store = this.requireDatabaseStore();
    const stored = await store.get(scheduleId);
    if (!stored) {
      await this.dropSchedule(scheduleId);
      return undefined;
    }
    await this.applyDatabaseSchedule(stored);
    return this.schedules.get(scheduleId);
  }

  /**
   * One pass of the database sync: apply every database schedule whose
   * configuration changed since the last pass, each on its own.
   *
   * A full pass (the first one, and every `SCHEDULE_SYNC_FULL_PASS_EVERY`th)
   * reads every live schedule and also drops any this server holds that are no
   * longer in the database. Passes never overlap: a call during a pass returns
   * that pass. Throws when the database cannot be read; the schedules this
   * server holds keep running as they were.
   */
  public async syncDatabaseSchedules(options: { full?: boolean } = {}): Promise<IScheduleSyncResult> {
    if (!this.databaseStore) return { full: false, added: [], updated: [], removed: [] };
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.runSyncPass(this.databaseStore, options.full === true).finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async runSyncPass(store: IDatabaseScheduleStore, requestedFull: boolean): Promise<IScheduleSyncResult> {
    const full = requestedFull || !this.databaseLoaded || this.syncPasses % SCHEDULE_SYNC_FULL_PASS_EVERY === 0;
    const result: IScheduleSyncResult = { full, added: [], updated: [], removed: [] };
    const record = (id: string, change: 'added' | 'updated' | 'removed' | 'unchanged') => {
      if (change !== 'unchanged') result[change].push(id);
    };

    if (full) {
      const live = await store.loadAll();
      const liveIds = new Set(live.map((stored) => stored.config.id));
      for (const stored of live) {
        record(stored.config.id, await this.applyDatabaseSchedule(stored));
        this.advanceWatermark(stored.updatedAt || null);
      }
      for (const scheduled of [...this.schedules.values()]) {
        if (scheduled.source === 'database' && !liveIds.has(scheduled.config.id)) {
          await this.dropSchedule(scheduled.config.id);
          result.removed.push(scheduled.config.id);
        }
      }
      this.databaseLoaded = true;
    } else {
      const since = this.syncWatermark ? new Date(this.syncWatermark.getTime() - SCHEDULE_SYNC_OVERLAP_MS) : null;
      const changes = await store.changedSince(since);
      for (const stored of changes.schedules) {
        record(stored.config.id, await this.applyDatabaseSchedule(stored));
      }
      this.advanceWatermark(changes.watermark);
    }

    this.syncPasses++;
    if (result.added.length || result.updated.length || result.removed.length) {
      logger.info(
        `Database schedule sync (${full ? 'full' : 'changes'}): ` +
          `${result.added.length} added, ${result.updated.length} updated, ${result.removed.length} removed`,
      );
    }
    return result;
  }

  private advanceWatermark(candidate: Date | null): void {
    if (candidate && (!this.syncWatermark || candidate.getTime() > this.syncWatermark.getTime())) {
      this.syncWatermark = candidate;
    }
  }

  /**
   * Bring this server's copy of one database schedule in line with the store.
   * Only that schedule's task is stopped or started.
   */
  private async applyDatabaseSchedule(
    stored: IStoredSchedule,
  ): Promise<'added' | 'updated' | 'removed' | 'unchanged'> {
    const scheduleId = stored.config.id;
    const existing = this.schedules.get(scheduleId);

    if (stored.deletedAt) {
      if (!existing) return 'unchanged';
      await this.dropSchedule(scheduleId);
      return 'removed';
    }

    if (existing && existing.source !== 'database') {
      logger.error(`Schedule id ${scheduleId} is held by the ${existing.source} store; database copy ignored`);
      return 'unchanged';
    }

    if (existing && existing.revision === stored.revision) {
      // Same configuration: only the counters may have moved (another server ran it).
      this.copyCounters(existing, stored);
      return 'unchanged';
    }

    if (!existing) {
      if (!this.addSchedule(stored)) return 'unchanged';
      const added = this.schedules.get(scheduleId) as IScheduledWorkflow;
      if (this.isRunnable(added)) {
        await this.startSchedule(scheduleId).catch((error) =>
          logger.error(`Database schedule ${scheduleId} could not be started`, error),
        );
      }
      return 'added';
    }

    // Changed: stop this one task, take the new configuration (keeping the
    // in-flight flag), and start it again if it should run.
    await this.stopSchedule(scheduleId);
    if (!cron.validate(stored.config.schedule.cron)) {
      logger.error(`Invalid cron expression for schedule ${scheduleId}: ${stored.config.schedule.cron}`);
      this.schedules.delete(scheduleId);
      return 'removed';
    }
    this.copyDatabaseFields(existing, stored);
    if (this.isRunnable(existing)) {
      await this.startSchedule(scheduleId).catch((error) =>
        logger.error(`Database schedule ${scheduleId} could not be restarted`, error),
      );
    }
    return 'updated';
  }

  /** Stop and forget one schedule this server holds. */
  private async dropSchedule(scheduleId: string): Promise<void> {
    if (!this.schedules.has(scheduleId)) return;
    await this.stopSchedule(scheduleId);
    this.schedules.delete(scheduleId);
  }

  private requireDatabaseStore(): IDatabaseScheduleStore {
    if (!this.databaseStore) throw new Error('Database schedules are turned off on this server');
    return this.databaseStore;
  }

  private scheduleNextSync(): void {
    if (!this.databaseStore || this.syncIntervalMs <= 0 || !this._isInitialized) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncDatabaseSchedules()
        .catch((error) =>
          logger.warn(`Database schedule sync failed; schedules keep running as last loaded (${errorMessage(error)})`),
        )
        .finally(() => this.scheduleNextSync());
    }, this.syncIntervalMs);
    // The sync must not keep the process alive on its own.
    this.syncTimer.unref?.();
  }

  private countBySource(source: ScheduleSource): number {
    let count = 0;
    for (const scheduled of this.schedules.values()) {
      if (scheduled.source === source) count++;
    }
    return count;
  }

  /**
   * Get scheduler statistics
   */
  public getStats(): ISchedulerStats {
    let activeSchedules = 0;
    for (const scheduled of this.schedules.values()) {
      if (scheduled.task) activeSchedules++;
    }
    return {
      ...this.stats,
      activeSchedules,
      totalSchedules: this.schedules.size,
    };
  }

  /**
   * Get all schedules
   */
  public getSchedules(): Map<string, IScheduledWorkflow> {
    return new Map(this.schedules);
  }

  /**
   * Get a specific schedule
   */
  public getSchedule(scheduleId: string): IScheduledWorkflow | undefined {
    return this.schedules.get(scheduleId);
  }

  /**
   * Get all schedules for a specific workflow by ID
   * Workflow IDs follow the pattern: "namespace.WorkflowName@version" (e.g., "core.CleanCacheWorkflow@1.0.0")
   *
   * A schedule matches when its workflow id is exactly the one given. A
   * database schedule without a pinned version (workflow id `nameSpace.name`)
   * runs the newest registered version at each firing, so it also matches the
   * full id of that version. File schedules match on their id only, as before.
   * @param workflowId - The complete workflow ID to filter by
   * @returns Array of scheduled workflows matching the workflow ID
   */
  public getSchedulesForWorkflow(workflowId: string): IScheduledWorkflow[] {
    const matchingSchedules: IScheduledWorkflow[] = [];
    const newestByName = new Map<string, string | null>();
    const newestIdOf = (nameSpace: string, name: string): string | null => {
      const key = `${nameSpace}.${name}`;
      if (!newestByName.has(key)) {
        let newest: any;
        try {
          newest = this.workflowRunner?.getWorkflowByName?.(nameSpace, name);
        } catch {
          newest = undefined;
        }
        newestByName.set(key, newest ? `${newest.nameSpace}.${newest.name}@${newest.version}` : null);
      }
      return newestByName.get(key) as string | null;
    };

    for (const [, scheduledWorkflow] of this.schedules) {
      const { workflow } = scheduledWorkflow.config;
      
      // Check workflow ID match
      if (workflow.id === workflowId) {
        matchingSchedules.push(scheduledWorkflow);
        continue;
      }

      if (
        scheduledWorkflow.source === 'database' &&
        !workflow.version &&
        workflow.nameSpace &&
        workflow.name &&
        workflowId.startsWith(`${workflow.nameSpace}.${workflow.name}@`) &&
        newestIdOf(workflow.nameSpace, workflow.name) === workflowId
      ) {
        matchingSchedules.push(scheduledWorkflow);
      }
    }

    logger.debug(`Found ${matchingSchedules.length} schedules for workflow ${workflowId}`);

    return matchingSchedules;
  }

  /**
   * Filter schedules by workflow properties (namespace, name, version)
   * This method parses workflow IDs and matches against the provided criteria.
   * Workflow IDs follow the pattern: "namespace.WorkflowName@version" (e.g., "core.CleanCacheWorkflow@1.0.0")
   * @param nameSpace - Optional namespace to filter by (e.g., "core")
   * @param name - Optional workflow name to filter by (e.g., "CleanCacheWorkflow")
   * @param version - Optional version to filter by (e.g., "1.0.0")
   * @returns Array of scheduled workflows matching the criteria
   */
  public filterSchedulesByWorkflowProperties(
    nameSpace?: string,
    name?: string,
    version?: string
  ): IScheduledWorkflow[] {
    const matchingSchedules: IScheduledWorkflow[] = [];

    for (const [, scheduledWorkflow] of this.schedules) {
      const { workflow } = scheduledWorkflow.config;
      
      // Parse workflow ID: "namespace.WorkflowName@version"
      const workflowIdParts = this.parseWorkflowId(workflow.id);
      
      // Check namespace match if specified
      if (nameSpace && workflowIdParts.nameSpace !== nameSpace) {
        continue;
      }
      
      // Check name match if specified
      if (name && workflowIdParts.name !== name) {
        continue;
      }
      
      // Check version match if specified
      if (version && workflowIdParts.version !== version) {
        continue;
      }
      
      matchingSchedules.push(scheduledWorkflow);
    }

    logger.debug(
      `Found ${matchingSchedules.length} schedules matching criteria` +
      (nameSpace ? ` (namespace: ${nameSpace})` : '') +
      (name ? ` (name: ${name})` : '') +
      (version ? ` (version: ${version})` : '')
    );

    return matchingSchedules;
  }

  /**
   * Parse a workflow ID into its component parts
   * @param workflowId - The workflow ID to parse (e.g., "core.CleanCacheWorkflow@1.0.0")
   * @returns Object containing namespace, name, and version
   */
  private parseWorkflowId(workflowId: string): { nameSpace: string; name: string; version: string } {
    // Default values
    let nameSpace = '';
    let name = workflowId;
    let version = '';

    try {
      // Split by @ to separate version
      const atIndex = workflowId.lastIndexOf('@');
      if (atIndex !== -1) {
        version = workflowId.substring(atIndex + 1);
        name = workflowId.substring(0, atIndex);
      }

      // Split by . to separate namespace and name
      const dotIndex = name.lastIndexOf('.');
      if (dotIndex !== -1) {
        nameSpace = name.substring(0, dotIndex);
        name = name.substring(dotIndex + 1);
      }
    } catch (error) {
      logger.warn(`Failed to parse workflow ID: ${workflowId}`, error);
    }

    return { nameSpace, name, version };
  }

  /**
   * Stop the scheduler
   */
  public async stop(): Promise<void> {
    try {
      logger.info('Stopping WorkflowScheduler');

      if (this.stopWatching) {
        this.stopWatching();
        this.stopWatching = null;
      }

      if (this.reloadDebounceTimer) {
        clearTimeout(this.reloadDebounceTimer);
        this.reloadDebounceTimer = null;
      }

      if (this.syncTimer) {
        clearTimeout(this.syncTimer);
        this.syncTimer = null;
      }

      // Stop all schedules
      for (const [id] of this.schedules) {
        await this.stopSchedule(id);
      }

      this._isInitialized = false;
      logger.info('WorkflowScheduler stopped');
    } catch (error) {
      logger.error('Failed to stop WorkflowScheduler', error);
      throw error;
    }
  }

  /**
   * Check if scheduler is initialized
   */
  public isInitialized(): boolean {
    return this._isInitialized;
  }
}
