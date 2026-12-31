import { 
  IWorkflowInstance, 
  IWorkflowDependency, 
  IWorkflowLifecycleStats,
  IWorkflowHistoryFilter,
  IWorkflowHistoryPagination,
  IPaginatedWorkflowHistory,
  IWorkflowHistoryItem,
  IWorkflowExecutionStats,
  WorkflowESStatus,
} from "@reactory/server-modules/reactory-core/workflow/LifecycleManager/LifecycleManager";
import { ISecurityStats } from "@reactory/server-modules/reactory-core/workflow/SecurityManager/SecurityManager";
import { IWorkflowConfig } from "@reactory/server-modules/reactory-core/workflow/ConfigurationManager/ConfigurationManager";
import { IScheduleConfig, IScheduledWorkflow, ISchedulerStats } from "@reactory/server-modules/reactory-core/workflow/Scheduler/Scheduler";
// Re-export types from LifecycleManager for convenience
export {
  type IWorkflowHistoryFilter,
  type IWorkflowHistoryPagination,
  type IPaginatedWorkflowHistory,
  type IWorkflowHistoryItem,
  type IWorkflowExecutionStats,
  WorkflowESStatus,
};

// Re-export YAML error types
export type { YamlLoadStage, YamlLoadStatus, IYamlLoadError };

// Workflow Service Types
export interface IWorkflowSystemStatus {
  system: {
    initialized: boolean;
    status: 'HEALTHY' | 'INITIALIZING' | 'ERROR';
    timestamp: Date;
  };
  lifecycle: IWorkflowLifecycleStats;
  errors: Map<string, IWorkflowErrorStats>;
  configuration: IConfigurationStats;
  security: ISecurityStats;
}

export interface IWorkflowErrorStats {
  errorType: string;
  count: number;
  lastOccurrence: Date;
  workflowName?: string;
  message?: string;
  stack?: string;
}

export interface IConfigurationStats {
  totalConfigurations: number;
  activeConfigurations: number;
  validationErrors: number;
  lastValidated?: Date;
  defaultSettings?: any;
  customSettings?: any;
}

export interface IWorkflowExecutionInput {
  input: any;
  tags?: string[];
  priority?: number;
  timeout?: number;  
}

export interface IScheduleConfigInput {
  id?: string;
  name: string;
  description?: string;
  /**
   * `PLATFORM` (a schedule file, workflow administrators only) or `PERSONAL`
   * (a database schedule owned by the caller). Omitted: platform for a workflow
   * administrator, personal for everyone else. See `ownedSchedules.ts`.
   */
  kind?: 'PLATFORM' | 'PERSONAL' | string;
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
  properties?: any;
  propertiesFormId?: string;
  retry?: {
    attempts: number;
    delay: number;
  };
  timeout?: number;
  maxConcurrent?: number;
}

export interface IUpdateScheduleInput {
  name?: string;
  description?: string;
  workflow?: {
    id: string;
    version?: string;
    name?: string;
    nameSpace?: string;
  };
  schedule?: {
    cron: string;
    timezone?: string;
    enabled?: boolean;
  };
  properties?: any;
  propertiesFormId?: string;
  retry?: {
    attempts: number;
    delay: number;
  };
  timeout?: number;
  maxConcurrent?: number;
}

export interface IWorkflowFilterInput {
  searchString?: string;
  nameSpace?: string;
  name?: string;
  version?: string;
  ids?: string[];
  tags?: string[];
  status?: string;
  author?: string;
  isActive?: boolean;
  hasSchedule?: boolean;
  hasErrors?: boolean;
  neverRun?: boolean;
  recentlyUpdated?: boolean;
  /** ALL (default), MINE, SHARED_WITH_ME or PLATFORM. */
  scope?: string;
  /** User-owned workflows of this owner. Another owner's: workflow administrators only. */
  ownerId?: string;
}

export interface IInstanceFilterInput {
  id?: string;
  nameSpace?: string;
  name?: string;
  version?: string;
  status?: string;
  createdBy?: string;
  startTimeFrom?: Date;
  startTimeTo?: Date;
}

export interface IAuditFilterInput {
  workflowName?: string;
  nameSpace?: string;
  action?: string;
  resource?: string;
  userId?: string;
  success?: boolean;
  timestampFrom?: Date;
  timestampTo?: Date;
}

export interface IPaginationInput {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'ASC' | 'DESC';
}

export interface IPaginationInfo {
  page: number;
  pages: number;
  limit: number;
  total: number;
}

export interface IWorkflowOperationResult {
  success: boolean;
  message?: string;
  data?: any;
}

export interface IWorkflowStatistics {
  totalExecutions: number;
  successfulExecutions: number;
  failedExecutions: number;
  averageExecutionTime: number;
}

/**
 * Options controlling how much work `getWorkflows` does to build its result.
 *
 * Enrichment is not free: `statistics` requires an aggregation over the whole
 * workflow-instance collection, which is the single most expensive read in the
 * platform. Callers that only need identity (id / name / version) - such as the
 * support-ticket AI action, which just picks the newest version to launch -
 * must be able to say so explicitly instead of paying for a scan they discard.
 */
export interface IWorkflowQueryOptions {
  /**
   * Include per-workflow execution `statistics`. Defaults to FALSE.
   *
   * When false no instance aggregation is performed at all and `statistics` is
   * omitted from the result. Filters that are *defined in terms of* statistics
   * (`hasErrors`, `neverRun`) force this on, because otherwise they would
   * silently filter on a value that was never computed.
   */
  includeStatistics?: boolean;

  /**
   * Maximum age of the cached instance-stats snapshot, in milliseconds.
   *
   * Defaults to WORKFLOW_STATS_CACHE_MS (30s). Only used when statistics are
   * included. 0 disables caching.
   */
  statsMaxAgeMs?: number;
}

/**
 * A retention sweep request.
 *
 * Retention is expressed in days rather than dates so that a scheduled sweep
 * does not have to compute cutoffs itself, and so the intent is visible in the
 * caller.
 */
export interface IWorkflowRetentionInput {
  /** Delete terminal instances created more than this many days ago. */
  olderThanDays: number;
  /**
   * Statuses eligible for sweeping. Defaults to Complete + Terminated.
   * Runnable/Suspended instances are NEVER swept - they are live work.
   */
  statuses?: string[];
  /** Max instances to process in a single call. Defaults to 500. */
  batchSize?: number;
  /** Max batches to process. Defaults to 20 (caps one run's work). */
  maxBatches?: number;
  /** Report what would be deleted without deleting. */
  dryRun?: boolean;
}

export interface IWorkflowRetentionResult {
  success: boolean;
  message?: string;
  /** Instances matched by the retention predicate across all batches. */
  matched: number;
  /** Instances actually deleted (0 when dryRun). */
  deleted: number;
  /** Batches executed. */
  batches: number;
  /** True when more work remains (hit maxBatches). */
  hasMore: boolean;
  cutoff: string;
  statuses: string[];
  dryRun: boolean;
  durationMs: number;
}

/**
 * An archive request.
 *
 * Same bounded-batch / dry-run contract as the retention sweep, so an operator
 * has one mental model: `olderThanDays` + `batchSize` + `maxBatches` + `dryRun`.
 * The difference is what happens to a matched row: it is written to disk and
 * verified BEFORE it is deleted.
 */
export type IWorkflowArchiveInput =
  import('@reactory/server-modules/reactory-core/workflow/ArchiveManager/WorkflowArchiveService').IWorkflowArchiveInput;

/** Outcome of an archive run (see WorkflowArchiveService). */
export type IWorkflowArchiveResult =
  import('@reactory/server-modules/reactory-core/workflow/ArchiveManager/WorkflowArchiveService').IWorkflowArchiveResult;

export interface RegisteredWorkflow {
  id: string;
  name: string;
  nameSpace: string;
  version: string;
  description: string;
  tags: string[];
  author: string;
  createdAt: Date;
  updatedAt: Date;
  isActive: boolean;
  status: 'INACTIVE' | 'ACTIVE' | 'PAUSED' | 'CANCELLED' | 'COMPLETED' | 'FAILED';
  configuration: IWorkflowConfig;
  instances: IWorkflowInstance[];
  dependencies: IWorkflowDependency[];
  schedule: IScheduleConfig;
  schedules: IScheduleConfig[];
  statistics: IWorkflowStatistics;
  errors: IWorkflowErrorStats[];
}

export interface IWorkflowMetrics {
  lifecycle: IWorkflowLifecycleStats;
  scheduler: ISchedulerStats;
  errors: Map<string, IWorkflowErrorStats>;
  configuration: IConfigurationStats;
  security: ISecurityStats;
}

export interface IWorkflowConfigurationResponse {
  configurations: Record<string, IWorkflowConfig>;
  validation: {
    isValid: boolean;
    errors: any[];
    warnings: any[];
  };
}

export interface IPaginatedWorkflows {
  workflows: RegisteredWorkflow[];
  pagination: IPaginationInfo;
}

export interface IWorkflowRegistryStats {
  totalWorkflows: number;
  activeWorkflows: number;
  inactiveWorkflows: number;
  nameSpaces: string[];
  versions: Record<string, string[]>;
  lastRegistered: Date;
  registrationErrors: number;
}

export interface IWorkflowRegistryResponse {
  workflows: RegisteredWorkflow[];
  stats: IWorkflowRegistryStats;
}

export interface IPaginatedInstances {
  instances: IWorkflowInstance[];
  pagination: IPaginationInfo;
}

export interface IPaginatedSchedules {
  schedules: IScheduledWorkflow[];
  pagination: IPaginationInfo;
}

export interface IFilteredSchedulesResponse {
  schedules: IScheduledWorkflow[];
  filter: {
    nameSpace?: string;
    name?: string;
    version?: string;
  };
  pagination: IPaginationInfo;
}

export interface IAuditLogEntry {
  // Define properties based on usage or expectation
  id?: string;
  timestamp?: Date;
  [key: string]: any; 
}

export interface IPaginatedAuditLogs {
  entries: IAuditLogEntry[];
  pagination: IPaginationInfo;
}

export interface IWorkflowStatusResponse {
  status: 'ACTIVE' | 'INACTIVE' | 'PAUSED' | 'CANCELLED' | 'COMPLETED' | 'FAILED';
  errors?: IWorkflowErrorStats[];
  statistics?: IWorkflowStatistics;
  configuration?: IWorkflowConfig;
  instances?: IWorkflowInstance[];
  dependencies?: IWorkflowDependency[];
  schedule?: IScheduleConfig;
  schedules?: IScheduleConfig[];  
}

export type WorkflowSourceType = 'MODULE' | 'CATALOG' | 'USER';

/**
 * The processing stage at which a YAML load error occurred.
 * Used to provide fine-grained diagnostic information to the UI.
 */
export type YamlLoadStage = 'REGISTRY' | 'FILE_RESOLVE' | 'FILE_READ' | 'PARSE' | 'VALIDATION';

/**
 * Overall YAML load status.
 * - SUCCESS    - fully loaded and parsed without errors
 * - PARTIAL    - loaded but with validation warnings
 * - NOT_FOUND  - workflow not in registry or file could not be found
 * - IO_ERROR   - file was found but could not be read
 * - PARSE_ERROR - file was read but YAML could not be parsed
 * - REGISTRY_ERROR - the workflow exists but is not a YAML type
 */
export type YamlLoadStatus =
  | 'SUCCESS'
  | 'PARTIAL'
  | 'NOT_FOUND'
  | 'IO_ERROR'
  | 'PARSE_ERROR'
  | 'REGISTRY_ERROR';

/**
 * Describes a single error that occurred during YAML definition loading.
 * Multiple errors can be attached to a single load result.
 */
export interface IYamlLoadError {
  /** The processing stage at which the error occurred */
  stage: YamlLoadStage;
  /** Human-readable description of the error */
  message: string;
  /** Short machine-readable error code */
  code?: string;
  /** Line number within the YAML source (populated for parse errors) */
  line?: number;
  /** Column number within the YAML source (populated for parse errors) */
  column?: number;
  /** Original stack trace (populated in development mode) */
  stack?: string;
}

export interface IYamlWorkflowDefinitionResult {
  nameSpace: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  tags?: string[];
  inputs?: Record<string, any>;
  outputs?: Record<string, any>;
  variables?: Record<string, any>;
  metadata?: any;
  steps: any[];
  designer?: any;
  /** The raw YAML source text (present even when there are parse errors, so the UI can display it) */
  yamlSource?: string;
  /** The source type indicating where this definition was loaded from */
  sourceType?: WorkflowSourceType;
  /** The resolved file path the definition was loaded from */
  location?: string;
  /** Overall load status -- SUCCESS means the definition is fully usable */
  loadStatus: YamlLoadStatus;
  /** Ordered list of errors captured at each processing stage */
  errors?: IYamlLoadError[];
}

// ─── Workflow Definition Save/Validate Input Types ──────────────────────────

export interface IDesignerPositionInput {
  x: number;
  y: number;
}

export interface IDesignerSizeInput {
  width: number;
  height: number;
}

export interface IDesignerCanvasSettingsInput {
  zoom?: number;
  panX?: number;
  panY?: number;
  gridSize?: number;
  snapToGrid?: boolean;
}

export interface IDesignerConnectionMetadataInput {
  id?: string;
  sourceStepId: string;
  sourcePort: string;
  targetStepId: string;
  targetPort: string;
  points?: IDesignerPositionInput[];
  style?: string;
  color?: string;
  label?: string;
}

export interface IDesignerNoteInput {
  id: string;
  text: string;
  position: IDesignerPositionInput;
  size?: IDesignerSizeInput;
  color?: string;
}

export interface IDesignerGroupInput {
  id: string;
  label: string;
  stepIds: string[];
  color?: string;
  collapsed?: boolean;
}

export interface IDesignerPortMetadataInput {
  name: string;
  label?: string;
  position?: IDesignerPositionInput;
  dataType?: string;
}

export interface IStepDesignerPortsMetadataInput {
  inputs?: IDesignerPortMetadataInput[];
  outputs?: IDesignerPortMetadataInput[];
}

export interface IStepDesignerMetadataInput {
  position?: IDesignerPositionInput;
  size?: IDesignerSizeInput;
  color?: string;
  icon?: string;
  collapsed?: boolean;
  helpText?: string;
  ports?: IStepDesignerPortsMetadataInput;
}

export interface IDesignerMetadataInput {
  canvas?: IDesignerCanvasSettingsInput;
  connections?: IDesignerConnectionMetadataInput[];
  notes?: IDesignerNoteInput[];
  groups?: IDesignerGroupInput[];
}

export interface IWorkflowStepInput {
  id: string;
  name?: string;
  description?: string;
  type: string;
  enabled?: boolean;
  continueOnError?: boolean;
  timeout?: number;
  /** Step retry policy (maxAttempts, backoffStrategy, initialDelay, maxDelay, retryOnErrors). */
  retryPolicy?: any;
  inputs?: any;
  outputs?: any;
  condition?: string;
  dependsOn?: any;
  config?: any;
  steps?: IWorkflowStepInput[];
  designer?: IStepDesignerMetadataInput;
}

export interface IWorkflowDefinitionInput {
  nameSpace: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  tags?: string[];
  inputs?: any;
  outputs?: any;
  variables?: any;
  metadata?: any;
  steps: IWorkflowStepInput[];
  designer?: IDesignerMetadataInput;
}

export interface IWorkflowValidationError {
  field?: string;
  message: string;
  code?: string;
}

export interface IWorkflowValidationResult {
  isValid: boolean;
  errors?: IWorkflowValidationError[];
  warnings?: IWorkflowValidationError[];
}

export interface IReactoryWorkflowService extends Reactory.Service.IReactoryDefaultService {
  // System Status & Health
  getSystemStatus(): Promise<IWorkflowSystemStatus>;
  getWorkflowMetrics(): Promise<IWorkflowMetrics>;
  getWorkflowConfigurations(): Promise<IWorkflowConfigurationResponse>;
  
  // Workflow Registry
  getWorkflows(
    filter?: IWorkflowFilterInput,
    pagination?: IPaginationInput,
    options?: IWorkflowQueryOptions
  ): Promise<IPaginatedWorkflows>;
  getWorkflowRegistry(): Promise<IWorkflowRegistryResponse>;
  getWorkflow(nameSpace: string, name: string): Promise<RegisteredWorkflow>;
  getWorkflowWithId(id: string): Promise<RegisteredWorkflow>;
  
  // YAML Workflow Definitions
  /** Load and parse a YAML workflow definition from the workflow's registered location */
  getWorkflowYamlDefinition(nameSpace: string, name: string, version?: string): Promise<IYamlWorkflowDefinitionResult>;
  
  // Workflow Instances (in-memory)
  getWorkflowInstances(filter?: IInstanceFilterInput, pagination?: IPaginationInput): Promise<IPaginatedInstances>;
  getWorkflowInstance(instanceId: string): Promise<IWorkflowInstance>;
  startWorkflow(
    workflowId: string,
    input?: IWorkflowExecutionInput,
    options?: { origin?: import('@reactory/server-modules/reactory-core/workflow/WorkflowRunner/runStamp').IWorkflowRunOrigin },
  ): Promise<IWorkflowInstance>;
  pauseWorkflowInstance(instanceId: string): Promise<IWorkflowOperationResult>;
  resumeWorkflowInstance(instanceId: string): Promise<IWorkflowOperationResult>;
  /**
   * Cancel a running instance. `reason` (optional) is persisted as the
   * instance's termination reason so a cancelled run can be told apart from a
   * crash / OOM / provider failure in the history view.
   */
  cancelWorkflowInstance(instanceId: string, reason?: string): Promise<IWorkflowOperationResult>;

  /**
   * Record worktree salvage facts for a terminated run (path, branch, HEAD,
   * dirty state). While the record is unresolved the instance cannot be deleted.
   */
  recordWorkflowSalvage(
    instanceId: string,
    input: {
      worktreePath?: string;
      branch?: string;
      headSha?: string;
      dirty?: boolean;
      changedFileCount?: number;
      message?: string;
      required?: boolean;
    },
  ): Promise<IWorkflowOperationResult>;

  /** Resolve a salvage record (commit SHA, published SHA, or acknowledgement). */
  acknowledgeWorkflowSalvage(
    instanceId: string,
    input?: {
      acknowledgedBy?: string;
      note?: string;
      salvageSha?: string;
      publishedSha?: string;
    },
  ): Promise<IWorkflowOperationResult>;

  // Workflow Events (signal / continue steps that are waiting for an event)
  /**
   * Publish a raw event to the workflow engine, waking any step waiting on the
   * given (eventName, eventKey) pair.
   */
  publishWorkflowEvent(
    eventName: string,
    eventKey: string,
    eventData?: any,
    /**
     * Tenant that owns the waiting instance. Defaults to the calling context's
     * partner. Event subscriptions are matched strictly by tenant, so a publish for
     * another tenant's instance MUST pass it or the event is silently discarded.
     */
    tenantId?: string
  ): Promise<IWorkflowOperationResult>;
  /**
   * Resolve the event(s) an instance is currently waiting on and publish them,
   * continuing the suspended step(s). When `stepId` is supplied only the
   * matching waiting step is signalled; otherwise every waiting step is.
   * The operation result `data` contains the list of signalled events.
   */
  signalWorkflowInstance(instanceId: string, eventData?: any, stepId?: string): Promise<IWorkflowOperationResult>;
  
  // Workflow History (MongoDB persistence)
  getWorkflowHistory(
    filter?: IWorkflowHistoryFilter,
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory>;
  getWorkflowHistoryById(instanceId: string): Promise<IWorkflowHistoryItem | null>;
  /** Whether the caller may have the run's log, and its definition id when the run is live. */
  getWorkflowInstanceLogAccess(instanceId: string): Promise<{ permitted: boolean; definitionId: string | null }>;
  getWorkflowHistoryByDefinitionId(
    workflowDefinitionId: string,
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory>;
  getWorkflowHistoryByStatus(
    status: WorkflowESStatus | WorkflowESStatus[],
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory>;
  getWorkflowExecutionStats(): Promise<IWorkflowExecutionStats>;
  searchWorkflowHistory(
    searchTerm: string,
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory>;
  getRecentWorkflowExecutions(limit?: number): Promise<IWorkflowHistoryItem[]>;
  
  // Workflow History Management
  deleteWorkflowHistory(instanceId: string): Promise<IWorkflowOperationResult>;
  deleteWorkflowHistoryBatch(instanceIds: string[]): Promise<IWorkflowOperationResult>;
  clearWorkflowHistory(workflowDefinitionId: string): Promise<IWorkflowOperationResult>;

  /** Time-scoped retention sweep of terminal instances (COMPLETE / TERMINATED only). */
  sweepWorkflowInstances(input: IWorkflowRetentionInput): Promise<IWorkflowRetentionResult>;

  /**
   * Archive terminal instances older than a cutoff to disk, then delete exactly
   * what was verified. Supersedes the delete-only sweep on the automatic path.
   */
  archiveWorkflowInstances(input: IWorkflowArchiveInput): Promise<IWorkflowArchiveResult>;
  
  // Workflow Schedules
  getWorkflowSchedules(pagination?: IPaginationInput): Promise<IPaginatedSchedules>;
  getWorkflowSchedule(scheduleId: string): Promise<IScheduledWorkflow>;
  getWorkflowSchedulesForWorkflowId(workflowId: string): Promise<IScheduleConfig[]>; 
  createWorkflowSchedule(config: IScheduleConfigInput): Promise<IScheduledWorkflow>;
  updateWorkflowSchedule(scheduleId: string, updates: IUpdateScheduleInput): Promise<IScheduledWorkflow>;
  deleteWorkflowSchedule(scheduleId: string): Promise<IWorkflowOperationResult>;
  startSchedule(scheduleId: string): Promise<IWorkflowOperationResult>;
  stopSchedule(scheduleId: string): Promise<IWorkflowOperationResult>;
  reloadSchedules(): Promise<IWorkflowOperationResult>;
  /** The caller's own schedules in their current client. */
  getMyWorkflowSchedules(pagination?: IPaginationInput): Promise<IPaginatedSchedules>;
  /** One of the caller's own schedules in their current client, or null. */
  getMyWorkflowSchedule(scheduleId: string): Promise<any | null>;
  filterSchedulesByWorkflowProperties(
    nameSpace?: string,
    name?: string,
    version?: string,
    pagination?: IPaginationInput
  ): Promise<IFilteredSchedulesResponse>;
  
  // Audit and Monitoring
  getWorkflowAuditLog(filter?: IAuditFilterInput, pagination?: IPaginationInput): Promise<IPaginatedAuditLogs>;
  
  // Legacy Support
  getWorkflowStatus(name: string): Promise<IWorkflowStatusResponse>;
  startWorkflowLegacy(name: string, data: any): Promise<boolean>;
  
  // Error retrieval
  getWorkflowErrors(workflowId: string): Promise<Array<{ message: string; code: string; stack?: string }>>;
  
  // Workflow Definition CRUD
  /** Save (create or update) a workflow definition to the YAML catalog */
  saveWorkflowDefinition(definition: IWorkflowDefinitionInput): Promise<IYamlWorkflowDefinitionResult>;
  /** Save raw YAML text verbatim to the YAML catalog, preserving formatting and comments */
  saveWorkflowYaml(nameSpace: string, name: string, version: string, yamlContent: string): Promise<IYamlWorkflowDefinitionResult>;
  /** Delete a workflow definition from the YAML catalog */
  deleteWorkflowDefinition(nameSpace: string, name: string, version?: string): Promise<IWorkflowOperationResult>;
  /** Validate a workflow definition without saving it */
  validateWorkflowDefinition(definition: IWorkflowDefinitionInput): Promise<IWorkflowValidationResult>;

  // User-owned workflow definitions (WP-32); see userDefinitions.ts.
  createUserWorkflow(input: any): Promise<any>;
  saveUserWorkflowDraft(nameSpace: string, name: string, input: any): Promise<any>;
  publishUserWorkflow(nameSpace: string, name: string, version?: string | null): Promise<any>;
  disableUserWorkflow(nameSpace: string, name: string, version?: string | null): Promise<any>;
  enableUserWorkflow(nameSpace: string, name: string, version?: string | null): Promise<any>;
  deleteUserWorkflow(nameSpace: string, name: string): Promise<IWorkflowOperationResult>;
  setUserWorkflowAccess(nameSpace: string, name: string, access: any): Promise<any>;
  getUserWorkflow(nameSpace: string, name: string): Promise<any>;
  // Promotion to the trusted tier (WP-34); see userPromotion.ts.
  promoteUserWorkflow(nameSpace: string, name: string, contentHash: string, note?: string | null): Promise<any>;
  withdrawUserWorkflowPromotion(nameSpace: string, name: string, version: string, reason: string): Promise<any>;
  // Step approval in shared runs of promoted workflows (WP-37); see stepApprovals.ts.
  getStepApprovals(): Promise<any[]>;
  getStepApproval(id: string): Promise<any | null>;
  answerStepApproval(id: string, decision: string, reason?: string | null): Promise<{ request: any }>;
  getUserWorkflows(filter?: any, pagination?: IPaginationInput): Promise<any>;
  getRegisteredWorkflowPermissions(workflow: any): Promise<string[]>;
  getRegisteredWorkflowAccess(workflow: any): Promise<any | null>;
}
