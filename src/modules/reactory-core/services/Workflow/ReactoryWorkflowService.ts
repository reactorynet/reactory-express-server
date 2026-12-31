import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators';
import { roles } from '@reactory/server-core/authentication/decorators';
import {
  WorkflowRunner,
} from '@reactory/server-modules/reactory-core/workflow/WorkflowRunner/WorkflowRunner';
import { collectAndStripDesigner, reattachDesigner } from './designerMetadata';
import {
  WORKFLOW_ACCESS_SERVICE_ID,
  WorkflowAccessService,
} from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import type { WorkflowPermission } from '@reactory/server-modules/reactory-core/workflow/access/types';
import {
  scheduleAccessResource,
  scheduleConfigOf,
  scheduleTargetWorkflow,
  scheduleWorkflowId,
  withoutAdminOnlySettings,
} from './scheduleAccess';
import cron from 'node-cron';
import { BadRequestError, InsufficientPermissions } from '@reactory/server-core/exceptions';
import {
  assertNoRunAs,
  assertOwnerHasSecrets,
  auditScheduleChange,
  isOwnedSchedule,
  kindOfSchedule,
  ownershipFields,
  parseScheduleKind,
  personalScheduleTarget,
  scheduleRequiredSecrets,
  scheduleSecretNames,
  storedAsEntry,
} from './ownedSchedules';
import {
  MongoScheduleStore,
  type WorkflowScheduleChanges,
} from '@reactory/server-modules/reactory-core/workflow/Scheduler/MongoScheduleStore';
import {
  isDatabaseScheduleId,
  ScheduleStoreError,
  type IStoredSchedule,
} from '@reactory/server-modules/reactory-core/workflow/Scheduler/ScheduleStore';
import {
  cronIntervalViolation,
  readClientScheduleLimits,
  type IScheduleLimits,
} from '@reactory/server-modules/reactory-core/workflow/Scheduler/scheduleLimits';
import {
  isWorkflowAdminPrincipal,
  loadScheduleOwner,
} from '@reactory/server-modules/reactory-core/workflow/Scheduler/scheduleOwner';
import {
  findStartTarget,
  isHiddenWorkflow,
  registeredWorkflowId,
  selectWorkflowByName,
  unregisteredWorkflowResource,
  workflowAccessResource,
  workflowNotRegisteredError,
  type IRegisteredWorkflowEntry,
} from './workflowAccess';
import {
  UserWorkflowDefinitionOperations,
  applyWorkflowScope,
  type ICreateUserWorkflowInput,
  type IPublishUserWorkflowResult,
  type ISaveUserWorkflowDraftInput,
  type IUserWorkflowListFilter,
  type IUserWorkflowView,
  type IWorkflowAccessView,
} from './userDefinitions';
import type { IWorkflowSharingInput } from './userDefinitionSharing';
import { isUserOwnedWorkflowEntry } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowEntry';
import {
  WAIT_EVENT_TIMEOUT_CODE,
  findWaitEventTimeoutViolations,
  waitEventTimeoutMessage,
} from '@reactory/server-modules/reactory-core/workflow/YamlFlow/validators/WaitEventTimeoutContract';
import { 
  IReactoryWorkflowService,
  IWorkflowSystemStatus,
  IWorkflowExecutionInput,
  IScheduleConfigInput,
  IUpdateScheduleInput,
  IWorkflowFilterInput,
  IWorkflowQueryOptions,
  IWorkflowRetentionInput,
  IWorkflowRetentionResult,
  type IWorkflowArchiveInput,
  IWorkflowArchiveResult,
  IInstanceFilterInput,
  IAuditFilterInput,
  IPaginationInput,
  IWorkflowOperationResult,  
  IWorkflowErrorStats,
  IWorkflowMetrics,
  IWorkflowConfigurationResponse,
  IPaginatedWorkflows,
  IWorkflowRegistryResponse,
  RegisteredWorkflow,
  IPaginatedInstances,
  IPaginatedSchedules,
  IFilteredSchedulesResponse,
  IPaginatedAuditLogs,
  IWorkflowStatusResponse,
  IWorkflowHistoryFilter,
  IWorkflowHistoryPagination,
  IPaginatedWorkflowHistory,
  IWorkflowHistoryItem,
  IWorkflowExecutionStats,
  WorkflowESStatus,
  IYamlWorkflowDefinitionResult,
  IYamlLoadError,
  YamlLoadStatus,
  WorkflowSourceType,
  IWorkflowDefinitionInput,
  IWorkflowValidationResult,
  IWorkflowValidationError,
} from './types';
import { IScheduleConfig } from '@reactory/server-modules/reactory-core/workflow/Scheduler/Scheduler';
import {
  WorkflowArchiveFailureError,
  coerceBoolean,
} from '@reactory/server-modules/reactory-core/workflow/ArchiveManager/WorkflowArchiveService';
import { IWorkflowInstance, IWorkflowLifecycleStats, WorkflowStatus, WorkflowPriority, emptyInstanceStatsSnapshot } from '@reactory/server-modules/reactory-core/workflow/LifecycleManager/LifecycleManager';
import { RUN_CONTROL, RUN_READ, WorkflowRunAccess, emptyHistoryPage, runNotFound } from './runAccess';
import { taskEventTenant } from './taskEventTenant';
import type { IWorkflowRunOrigin } from '@reactory/server-modules/reactory-core/workflow/WorkflowRunner/runStamp';
import { normaliseRunAuthority } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/RunAuthority';
import { assertOwnersMayStart, assertSharedRunMayStartTarget } from './sharedRunStarts';
import { auditAccessRefusal, type AccessRefusalOperation } from './accessRefusals';
import { readWorkflowAuditLog } from './workflowAuditLog';
import { catalogNamespaceRefusal } from './catalogNamespace';
import { clearRunHistory, deleteRunHistory, deleteRunHistoryBatch } from './runHistoryDeletion';
import { userNamespaceRefusal } from '@reactory/server-modules/reactory-core/workflow/definitions/reservedUserNamespace';
import {
  SHARED_RUN_START_MARK_NOT_SETTABLE_CODE,
  sharedRunStartMarkNotSettableMessage,
  sharedRunStartMarkPaths,
} from '@reactory/server-modules/reactory-core/workflow/YamlFlow/policy/SharedRunStartPolicy';
import { assertMayMoveScheduleVersion, pinnedScheduleVersion, scheduleVersionFields } from './scheduleVersions';
import { answerStepApproval, getStepApproval, listStepApprovals, type IStepApprovalView } from './stepApprovals';
import { IConfigurationStats } from '@reactory/server-modules/reactory-core/workflow/ConfigurationManager/ConfigurationManager';
import { ISecurityStats } from '@reactory/server-modules/reactory-core/workflow/SecurityManager/SecurityManager';
import { IScheduledWorkflow, ISchedulerStats } from '@reactory/server-modules/reactory-core/workflow/Scheduler/Scheduler';

/**
 * Roles allowed to run the retention/archive path (`archiveWorkflowInstances`).
 *
 * #169 item 1: the GraphQL `sweepWorkflowInstances` mutation is `@auth`-guarded,
 * but this service METHOD had no guard at all — and every workflow reaches it
 * through `service_invoke`. It ARCHIVES and then DELETES rows from MongoDB, so a
 * workflow running under any ordinary user could destroy history that was never
 * exported. `core.WorkflowArchiveService.purgeArchives` has carried a guard since
 * #166; this is the same rule for the archiver.
 *
 * `SYSTEM` is in the list on purpose: the scheduled
 * `core.ArchiveWorkflowRuns@1.0.0` runs with no `runAs`, so the step's context is
 * the system context (its user carries `SYSTEM`). Silently stopping retention is
 * the failure mode to avoid here, so a schedule that DOES set `runAs` must name
 * an ADMIN / WORKFLOW_ADMIN / SYSADMIN user — see the test that pins the
 * scheduled path.
 *
 * `SYSADMIN` is included because it is the other platform role
 * (`utils/platformRoles.PLATFORM_ROLES`) beside `SYSTEM`.
 */
export const WORKFLOW_ARCHIVE_ROLES: string[] = ['ADMIN', 'WORKFLOW_ADMIN', 'SYSADMIN', 'SYSTEM'];

@service({
  name: "ReactoryWorkflowService",
  nameSpace: "core",
  version: "1.0.0",
  description: "Service for managing workflows in Reactory",
  id: "core.ReactoryWorkflowService@1.0.0",
  serviceType: "workflow",
  dependencies: []
})
class ReactoryWorkflowService implements IReactoryWorkflowService {

  name: string;
  nameSpace: string;
  version: string;

  context: Reactory.Server.IReactoryContext;
  props: any;
  workflowRunner: WorkflowRunner;

  /** Access decisions for the current context; see `getWorkflowAccess`. */
  private workflowAccess: WorkflowAccessService | null = null;

  /** Access to runs for the current context; see `runAccess`. */
  private workflowRunAccess: WorkflowRunAccess | null = null;

  /** The database schedule store; see `scheduleStore`. */
  private ownedScheduleStore: MongoScheduleStore | null = null;

  /** User-owned definitions for the current context; see `userWorkflows`. */
  private userWorkflowOperations: UserWorkflowDefinitionOperations | null = null;

  constructor(props: any, context: Reactory.Server.IReactoryContext) {
    this.props = props;
    this.context = context;    
  }

  async onStartup(): Promise<any> {
    if(!this.workflowRunner) {
      this.workflowRunner = WorkflowRunner.getInstance({}, this.context);
    }
    if (!this.workflowRunner.isInitialized()) {      
      await this.workflowRunner.initialize();
    }
    // Copying YAML definitions into the data catalog is a best-effort cache
    // step — a filesystem error, or a runner that reports its workflows oddly,
    // must not stop the workflow service from starting. It used to be awaited
    // bare, so anything it threw aborted onStartup.
    try {
      await this.syncYamlWorkflowDefinitions();
    } catch (error) {
      this.context.log(
        `YAML workflow catalog sync failed; continuing startup: ${(error as Error).message}`,
        { error },
        'warn'
      );
    }
    this.context.log(`Workflow service startup ${this.context.colors.green('STARTUP OKAY')} ✅`);
    return true;
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }
  
  setExecutionContext(executionContext: Reactory.Server.IReactoryContext): boolean {
    if (executionContext !== this.context) {
      this.workflowAccess = null;
      this.workflowRunAccess = null;
      this.userWorkflowOperations = null;
    }
    this.context = executionContext;
    return true;
  }

  // ── Access to workflow definitions ───────────────────────────────────────
  //
  // Every door to a workflow (GraphQL, the CLI, agent tools, the invoke_workflow
  // step, other modules) reaches it through this service, so the checks live
  // here rather than in the resolvers. A workflow the caller may not view is
  // answered for exactly as an unknown one, so its existence is not revealed.
  // Schedules start through the runner directly and are not checked here;
  // reading them is (`visibleSchedules`).

  /**
   * `core.WorkflowAccessService` for this service's context: the registered
   * service when the context provides it, otherwise a direct instance of the
   * same class.
   */
  private getWorkflowAccess(): WorkflowAccessService {
    if (!this.workflowAccess) {
      let provided: any = null;
      try {
        provided = typeof this.context?.getService === 'function'
          ? this.context.getService(WORKFLOW_ACCESS_SERVICE_ID)
          : null;
      } catch {
        provided = null;
      }
      this.workflowAccess = provided && typeof provided.filter === 'function' && typeof provided.can === 'function'
        ? provided as WorkflowAccessService
        : new WorkflowAccessService({}, this.context);
    }
    return this.workflowAccess;
  }

  /**
   * Access to workflow runs and their history for the current context (see
   * `runAccess.ts`): a run is for its initiator and for workflow administrators
   * and operators of its client. A run the caller may not see is answered for
   * exactly as an unknown one.
   */
  private runAccess(): WorkflowRunAccess {
    if (!this.workflowRunAccess) {
      this.workflowRunAccess = new WorkflowRunAccess(this.getWorkflowAccess(), this.context);
    }
    return this.workflowRunAccess;
  }

  /**
   * Operations on user-owned workflow definitions for the current context
   * (`userDefinitions.ts`).
   */
  private userWorkflows(): UserWorkflowDefinitionOperations {
    if (!this.userWorkflowOperations) {
      this.userWorkflowOperations = new UserWorkflowDefinitionOperations({
        context: this.context,
        access: () => this.getWorkflowAccess(),
        definitions: async () => {
          const runner = await this.getWorkflowRunner();
          const definitions = runner?.getUserDefinitions?.();
          if (!definitions) throw new BadRequestError('User-owned workflow definitions are turned off on this server');
          return definitions;
        },
        registry: async () => ((await this.getWorkflowRunner())?.getRegisteredWorkflows() || []) as any[],
      });
    }
    return this.userWorkflowOperations;
  }

  /** The registry entries the caller may `permission`, in their original order. */
  private async permittedWorkflows<T extends IRegisteredWorkflowEntry>(
    permission: WorkflowPermission,
    workflows: T[],
  ): Promise<T[]> {
    const candidates = (Array.isArray(workflows) ? workflows : []).filter((workflow) => !!workflow && !isHiddenWorkflow(workflow));
    if (candidates.length === 0) return [];
    return this.getWorkflowAccess().filter(permission, candidates, (workflow) => workflowAccessResource(workflow));
  }

  /** Whether the caller may `permission` this registry entry. */
  private async isPermitted(permission: WorkflowPermission, workflow: IRegisteredWorkflowEntry | null | undefined): Promise<boolean> {
    if (!workflow || isHiddenWorkflow(workflow)) return false;
    return this.getWorkflowAccess().can(permission, workflowAccessResource(workflow));
  }

  /**
   * `runner.getWorkflowByName` as the caller sees the registry: when the match
   * is hidden from them, the newest version they may view, or nothing.
   */
  private async findViewableWorkflowByName(
    runner: WorkflowRunner,
    nameSpace: string,
    name: string,
    version?: string,
    refusal?: AccessRefusalOperation,
  ): Promise<any> {
    const match = runner?.getWorkflowByName(nameSpace, name, version);
    if (!match) return undefined;
    if (await this.isPermitted('view', match as any)) return match;
    const sameName = (runner.getRegisteredWorkflows() || [])
      .filter((workflow: any) => workflow?.nameSpace === nameSpace && workflow?.name === name);
    const viewable = await this.permittedWorkflows('view', sameName as any[]);
    const found = selectWorkflowByName(viewable, nameSpace, name, version);
    if (!found && refusal) await this.auditRefusal(refusal, 'view', match);
    return found;
  }

  /**
   * Records that the caller was refused `permission` on a registered workflow
   * (`accessRefusals.ts`). One event per refused call; never throws.
   */
  private async auditRefusal(operation: AccessRefusalOperation, permission: WorkflowPermission, workflow: any): Promise<void> {
    try {
      if (!workflow || isHiddenWorkflow(workflow)) return;
      const resource = workflowAccessResource(workflow);
      const decision = await this.getWorkflowAccess().explain(permission, resource);
      await auditAccessRefusal(this.context, { operation, permission, resource, decision });
    } catch {
      /* the refusal stands whether or not it was recorded */
    }
  }

  /**
   * Throws unless the caller may start `workflowId`. A caller who may not even
   * view it gets the error an unknown workflow ends with.
   */
  private async assertMayStart(runner: WorkflowRunner, workflowId: string, version: string): Promise<void> {
    const registered = (runner?.getRegisteredWorkflows() || []) as any[];
    const target = findStartTarget(registered, workflowId);
    if (target && isHiddenWorkflow(target)) throw workflowNotRegisteredError(workflowId, version);

    const access = this.getWorkflowAccess();
    const resource = target ? workflowAccessResource(target) : unregisteredWorkflowResource(workflowId);
    if (await access.can('execute', resource)) return;
    if (target) await this.auditRefusal('start', 'execute', target);
    if (await access.can('view', resource)) {
      await access.assert('execute', resource);
    }
    throw workflowNotRegisteredError(workflowId, version);
  }

  /**
   * The schedules the caller may see, in their original order (see
   * `scheduleAccess.ts`): only schedules of workflows they may view, and
   * without `properties` and `runAs` unless the schedule rule allows them.
   * Works on scheduler entries and on flattened schedules alike; `entryOf`
   * finds the schedule in an item of another shape, and `redact` removes the
   * settings from such an item.
   */
  private async visibleSchedules<T>(
    runner: WorkflowRunner,
    items: T[],
    entryOf: (item: T) => any = (item) => item,
    redact: (item: T) => T = withoutAdminOnlySettings,
  ): Promise<T[]> {
    const list = (Array.isArray(items) ? items : []).filter((item) => !!scheduleConfigOf(entryOf(item)));
    if (list.length === 0) return [];
    const registered = (runner?.getRegisteredWorkflows() || []) as any[];
    const access = this.getWorkflowAccess();

    const viewableByWorkflow = new Map<string, Promise<boolean>>();
    const mayViewWorkflow = (schedule: any): Promise<boolean> => {
      const target = scheduleTargetWorkflow(registered, schedule);
      const key = target ? `registered:${registeredWorkflowId(target)}` : `unregistered:${scheduleWorkflowId(schedule) ?? ''}`;
      if (!viewableByWorkflow.has(key)) {
        viewableByWorkflow.set(key, target
          ? this.isPermitted('view', target)
          : access.can('view', unregisteredWorkflowResource(scheduleWorkflowId(schedule) ?? '')));
      }
      return viewableByWorkflow.get(key) as Promise<boolean>;
    };

    const visible: T[] = [];
    for (const item of list) {
      const schedule = entryOf(item);
      // A personal schedule is for its owner and the workflow administrators of
      // its client only; nobody else learns that it exists. Its owner keeps
      // seeing it after losing access to the workflow, to read why it was
      // disabled and to delete it.
      if (isOwnedSchedule(schedule)) {
        if (await access.can('view', scheduleAccessResource(schedule))) visible.push(item);
        continue;
      }
      if (!(await mayViewWorkflow(schedule))) continue;
      const seesSettings = await access.can('view', scheduleAccessResource(schedule));
      visible.push(seesSettings ? item : redact(item));
    }
    return visible;
  }

  /**
   * Copies YAML workflow definition files from their registered module location
   * to the $REACTORY_DATA/workflows/catalog directory so they can be loaded at
   * runtime.  This runs once during service startup.
   *
   * For each registered YAML workflow whose `location` is an absolute file path
   * the method:
   *   1. Resolves the catalog target path:
   *      $REACTORY_DATA/workflows/catalog/<nameSpace>/<name>/<version>/<name>.yaml
   *   2. Creates the target directory if it doesn't exist.
   *   3. Copies the source file if the catalog file is absent or stale.
   */
  private async syncYamlWorkflowDefinitions(): Promise<void> {
    const reactoryData = process.env.REACTORY_DATA;
    if (!reactoryData) {
      this.context.log('REACTORY_DATA env var is not set – skipping YAML workflow sync', {}, 'warn');
      return;
    }
    const { existsSync, mkdirSync, copyFileSync, statSync } = await import('fs');
    const path = await import('path');
    const fsDeps = { existsSync, mkdirSync, copyFileSync, statSync, path };

    const runner = await this.getWorkflowRunner();
    const workflows = runner.getRegisteredWorkflows();
    let copied = 0, skipped = 0, failed = 0;

    for (const workflow of workflows) {
      if (workflow.workflowType !== 'YAML') continue;
      // A user-owned definition lives in the definition store, not in a file.
      if (isUserOwnedWorkflowEntry(workflow as any)) continue;
      const { nameSpace, name, version = '1.0.0' } = workflow;
      const sourceFile = this.resolveYamlSourceFile(workflow, fsDeps);
      if (sourceFile == null) { skipped++; continue; }

      const result = this.copyYamlToCatalog(sourceFile, nameSpace, name, version, reactoryData, fsDeps);
      if (result === 'copied') copied++;
      else if (result === 'skipped') skipped++;
      else failed++;
    }

    this.context.log(
      `YAML workflow catalog sync complete: ${copied} copied, ${skipped} skipped, ${failed} failed`,
      { copied, skipped, failed },
      failed > 0 ? 'warn' : 'info'
    );
  }

  /** Resolve the absolute source YAML file path from a workflow registration. Returns null and logs when unresolvable. */
  private resolveYamlSourceFile(
    workflow: { nameSpace: string; name: string; version?: string; location?: string },
    deps: { existsSync: (p: string) => boolean; path: typeof import('path') }
  ): string | null {
    const { nameSpace, name, version = '1.0.0', location } = workflow;
    if (location && !location.startsWith('yaml:') && deps.path.isAbsolute(location) && deps.existsSync(location)) {
      return location;
    }
    if (location?.startsWith('yaml:')) {
      this.context.log(
        `Workflow ${nameSpace}.${name}@${version} uses legacy yaml: URI ("${location}"). ` +
        `Update the registration to an absolute file path.`,
        { nameSpace, name, version, location }, 'warn'
      );
      return null;
    }
    this.context.log(
      `Workflow ${nameSpace}.${name}@${version} is YAML but location is unresolvable ("${location ?? '(none)'}").`,
      { nameSpace, name, version }, 'warn'
    );
    return null;
  }

  /** Copy a single YAML file from its module source to the workflow catalog. */
  private copyYamlToCatalog(
    sourceFile: string,
    nameSpace: string,
    name: string,
    version: string,
    reactoryData: string,
    deps: {
      existsSync: (p: string) => boolean;
      mkdirSync: (p: string, opts?: any) => void;
      copyFileSync: (src: string, dst: string) => void;
      statSync: (p: string) => { mtime: Date };
      path: typeof import('path');
    }
  ): 'copied' | 'skipped' | 'error' {
    const { existsSync, mkdirSync, copyFileSync, statSync, path } = deps;
    const targetDir = path.join(reactoryData, 'workflows', 'catalog', nameSpace, name, version);
    const targetFile = path.join(targetDir, path.basename(sourceFile));
    try {
      if (existsSync(targetFile) && statSync(sourceFile).mtime <= statSync(targetFile).mtime) {
        return 'skipped';
      }
      if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
      copyFileSync(sourceFile, targetFile);
      this.context.log(
        `Synced YAML workflow ${nameSpace}.${name}@${version} → ${targetFile}`,
        { sourceFile, targetFile }, 'info'
      );
      return 'copied';
    } catch (err) {
      this.context.log(
        `Failed to sync YAML workflow ${nameSpace}.${name}@${version}: ${err instanceof Error ? err.message : String(err)}`,
        { sourceFile, targetFile, err }, 'error'
      );
      return 'error';
    }
  }

  // Helper method to get WorkflowRunner instance
  private async getWorkflowRunner(): Promise<WorkflowRunner> {
    if (!this.workflowRunner) {
      this.workflowRunner = WorkflowRunner.getInstance({}, this.context);
    }
    if (!this.workflowRunner.isInitialized()) {
      await this.workflowRunner.initialize();
    }
    return this.workflowRunner;
  }

  // System Status & Health
  async getSystemStatus(): Promise<IWorkflowSystemStatus> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      
      // Get data from WorkflowRunner singleton
      const lifecycleStats: IWorkflowLifecycleStats = workflowRunner
        ?.getLifecycleManager()
        ?.getStats() || {
          pausedWorkflows: 0,
          runningWorkflows: 0,
          completedWorkflows: 0,
          failedWorkflows: 0,
          cancelledWorkflows: 0,
          totalWorkflows: 0,
          averageExecutionTime: 0,
          lastCleanupTime: new Date(),
          resourceUtilization: {
            memory: 0,
            cpu: 0,
            disk: 0
          }
      };

      const errorStats: Map<string, IWorkflowErrorStats> =  workflowRunner.getAllErrorStats();
      const configStats: IConfigurationStats = workflowRunner.getConfigurationStats();
      const securityStats: ISecurityStats = workflowRunner.getSecurityStats();

      return {
        system: {
          initialized: workflowRunner?.isInitialized() || false,
          status: workflowRunner?.isInitialized() ? 'HEALTHY' : 'INITIALIZING',
          timestamp: new Date()
        },
        lifecycle: lifecycleStats,
        errors: errorStats,
        configuration: configStats,
        security: securityStats
      };
    } catch (error) {
      this.context.log('Error getting system status', { error }, 'error');
      throw error;
    }
  }

  async getWorkflowMetrics(): Promise<IWorkflowMetrics> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const systemStatus = await this.getSystemStatus();
      
      const schedulerStats: ISchedulerStats = workflowRunner?.getScheduler()?.getStats() || {
        activeSchedules: 0,
        totalSchedules: 0,
        totalRuns: 0,
        totalErrors: 0,
      };

      return {
        lifecycle: systemStatus.lifecycle,
        scheduler: schedulerStats,
        errors: systemStatus.errors,
        configuration: systemStatus.configuration,
        security: systemStatus.security
      };
    } catch (error) {
      this.context.log('Error getting workflow metrics', { error }, 'error');
      throw error;
    }
  }

  async getWorkflowConfigurations(): Promise<IWorkflowConfigurationResponse> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const configManager = workflowRunner?.getConfigurationManager();
      
      const configurations = configManager?.getAllConfigurations() || {};
      
      // Validate all configurations
      const errors: any[] = [];
      const warnings: any[] = [];
      let isValid = true;
      
      for (const [key, config] of Object.entries(configurations)) {
        const validation = configManager?.validateConfiguration(config as any);
        if (validation && !validation.isValid) {
          isValid = false;
          if (validation.errors) {
            errors.push(...validation.errors.map((e: any) => ({ ...e, configKey: key })));
          }
        }
        if (validation?.warnings) {
          warnings.push(...validation.warnings.map((w: any) => ({ ...w, configKey: key })));
        }
      }

      return {
        configurations,
        validation: {
          isValid,
          errors,
          warnings
        }
      };
    } catch (error) {
      this.context.log('Error getting workflow configurations', { error }, 'error');
      throw error;
    }
  }

  // Workflow Registry
  async getWorkflows(
    filter?: IWorkflowFilterInput,
    pagination?: IPaginationInput,
    options?: IWorkflowQueryOptions
  ): Promise<IPaginatedWorkflows> {
    try {
      const workflowRunner = await this.getWorkflowRunner();

      // Get registered workflows from WorkflowRunner, keeping only those the
      // caller may view. Everything below (statistics, filters, pagination
      // totals) is computed over this list.
      const registeredWorkflows = await workflowRunner?.getRegisteredWorkflows() as any as RegisteredWorkflow[] || [];
      const viewable = await this.permittedWorkflows('view', registeredWorkflows as any[]);
      // The scope (all, mine, shared with me, platform) and owner filters.
      const principal = await this.getWorkflowAccess().getPrincipal();
      const allWorkflows = applyWorkflowScope(viewable, filter, principal) as any as RegisteredWorkflow[];

      // Statistics are OPT-IN.
      //
      // Computing them requires an aggregation over the entire workflow-instance
      // collection (instances embed their executionPointers, ~65KB/row), which was
      // measured at ~50s on a 4.4GB collection - and the enrichment below used to
      // request it TWICE (once for byStatus, once for failed pointers). Callers
      // that only need identity - the support-ticket AI action just picks the
      // newest version to launch - must not pay for a scan whose result they drop.
      //
      // Filters defined in terms of statistics force the extra work on, otherwise
      // they would filter on a value nobody computed.
      const filterNeedsStatistics =
        filter?.hasErrors !== undefined || filter?.neverRun !== undefined;
      const includeStatistics = options?.includeStatistics === true || filterNeedsStatistics;

      // Get scheduler and lifecycle manager for active status
      const scheduler = workflowRunner?.getScheduler();
      const lifecycleManager = workflowRunner?.getLifecycleManager();

      // ONE provider scan, shared by both halves, coalesced and cached.
      // Counted over the caller's client only.
      const statsScope = includeStatistics ? await this.runAccess().listScope() : null;
      const snapshot = includeStatistics
        ? (statsScope
          ? await lifecycleManager?.getInstanceStatsSnapshot({ maxAgeMs: options?.statsMaxAgeMs, tenantId: statsScope.tenantId })
          : emptyInstanceStatsSnapshot())
        : null;
      const executionStats = snapshot?.stats ?? null;
      // Counts of non-terminated instances with failed execution pointers - these
      // capture step-level failures that workflow-es hasn't marked TERMINATED.
      const failedStepCounts = snapshot?.instancesWithFailedSteps ?? {};

      // Enrich workflows with execution stats and active status
      const enrichedWorkflows = await Promise.all(allWorkflows.map(async (workflow: any) => {
        const workflowId = `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;

        // Per-definition rollup (null when statistics were not requested).
        const stats = executionStats?.byWorkflowDefinition.find(
          s => s.workflowDefinitionId === workflowId
        );

        const totalExecutions = stats?.total || 0;
        const successfulExecutions = stats?.complete || 0;
        // Count both terminated workflows AND non-terminated instances with failed steps
        const terminatedCount = stats?.terminated || 0;
        const failedStepInstanceCount = failedStepCounts[workflowId] || 0;
        const failedExecutions = terminatedCount + failedStepInstanceCount;

        // Determine active status based on schedules and running instances
        let isActive = false;
        let hasSchedule = false;

        // Check if workflow has active schedules. Only schedules the caller may
        // see count: a personal schedule of someone else is not revealed here.
        const schedules = await this.visibleSchedules(workflowRunner, scheduler?.getSchedulesForWorkflow(workflowId) || []);
        if (schedules.length > 0) {
          hasSchedule = true;
          // Check if any schedule is enabled
          isActive = schedules.some((schedule: any) => schedule.config?.schedule?.enabled === true);
        }

        // Check if workflow has running instances
        if (!isActive) {
          const instances = lifecycleManager?.getInstancesByWorkflowId(workflowId) || [];
          const runningInstances = instances.filter((instance: any) =>
            instance.status === 'RUNNING' || instance.status === 'running'
          );
          if (runningInstances.length > 0) {
            isActive = true;
          }
        }

        return {
          ...workflow,
          isActive,
          hasSchedule,
          status: isActive ? 'ACTIVE' : 'INACTIVE',
          workflowType: workflow.workflowType || 'CODE',
          location: workflow.location || undefined,
          // Omitted entirely when statistics were not requested, so the resolver
          // returns null and the client sees no fabricated zeros.
          ...(includeStatistics
            ? {
                statistics: {
                  totalExecutions,
                  successfulExecutions,
                  failedExecutions,
                  averageExecutionTime: executionStats?.averageCompletionTime || 0
                }
              }
            : {}),
        };
      }));

      // Apply filters
      let filteredWorkflows = enrichedWorkflows;
      if (filter) {
        filteredWorkflows = enrichedWorkflows.filter((workflow: any) => {
          // Filter by searchString (searches across multiple fields)
          if (filter.searchString) {
            const searchLower = filter.searchString.toLowerCase().trim();
            const matchesSearch =
              workflow.name?.toLowerCase().includes(searchLower) ||
              workflow.nameSpace?.toLowerCase().includes(searchLower) ||
              workflow.description?.toLowerCase().includes(searchLower) ||
              workflow.version?.toLowerCase().includes(searchLower) ||
              workflow.tags?.some((tag: string) => tag.toLowerCase().includes(searchLower)) ||
              workflow.author?.toLowerCase().includes(searchLower) ||
              `${workflow.nameSpace}.${workflow.name}@${workflow.version}`.toLowerCase().includes(searchLower);

            if (!matchesSearch) return false;
          }

          // Filter by specific fields
          if (filter.nameSpace && workflow.nameSpace !== filter.nameSpace) return false;
          if (filter.name && workflow.name !== filter.name) return false;
          if (filter.version && workflow.version !== filter.version) return false;
          if (filter.isActive !== undefined && workflow.isActive !== filter.isActive) return false;
          if (filter.tags && !filter.tags.some((tag: string) => workflow.tags?.includes(tag))) return false;
          if (filter.author && workflow.author !== filter.author) return false;

          // Filter by IDs array
          if (filter.ids && filter.ids.length > 0) {
            const workflowId = `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;
            if (!filter.ids.includes(workflowId)) return false;
          }

          // Filter by hasSchedule
          if (filter.hasSchedule !== undefined && workflow.hasSchedule !== filter.hasSchedule) return false;

          // Filter by hasErrors (workflows with failed executions)
          if (filter.hasErrors !== undefined) {
            const hasErrors = (workflow.statistics?.failedExecutions || 0) > 0;
            if (hasErrors !== filter.hasErrors) return false;
          }

          // Filter by neverRun (workflows with no executions)
          if (filter.neverRun !== undefined) {
            const neverRun = (workflow.statistics?.totalExecutions || 0) === 0;
            if (neverRun !== filter.neverRun) return false;
          }

          // Filter by recentlyUpdated (workflows updated in last 24 hours)
          if (filter.recentlyUpdated !== undefined) {
            let recentlyUpdated = false;
            if (workflow.updatedAt) {
              const dayAgo = new Date();
              dayAgo.setDate(dayAgo.getDate() - 1);
              recentlyUpdated = new Date(workflow.updatedAt) > dayAgo;
            }
            if (recentlyUpdated !== filter.recentlyUpdated) return false;
          }

          return true;
        });
      }

      // Apply pagination
      const page = pagination?.page || 1;
      const limit = pagination?.limit || 10;
      const startIndex = (page - 1) * limit;
      const endIndex = startIndex + limit;

      const paginatedWorkflows = filteredWorkflows.slice(startIndex, endIndex);
      const total = filteredWorkflows.length;
      const pages = Math.ceil(total / limit);

      return {
        workflows: paginatedWorkflows,
        pagination: {
          page,
          pages,
          limit,
          total
        }
      };
    } catch (error) {
      this.context.log('Error getting workflows', { error }, 'error');
      throw error;
    }
  }

  async getWorkflowRegistry(): Promise<IWorkflowRegistryResponse> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const registeredWorkflows = workflowRunner?.getRegisteredWorkflows() as any as  RegisteredWorkflow[] || [];
      // Only the workflows the caller may view, and stats over those alone.
      const allWorkflows = await this.permittedWorkflows('view', registeredWorkflows as any[]) as any as RegisteredWorkflow[];
      
      const stats = {
        totalWorkflows: allWorkflows.length,
        activeWorkflows: allWorkflows.filter((w: any) => w.isActive).length,
        inactiveWorkflows: allWorkflows.filter((w: any) => !w.isActive).length,
        nameSpaces: [...new Set(allWorkflows.map((w: any) => w.nameSpace))],
        versions: allWorkflows.reduce((acc: any, w: any) => {
          if (!acc[`${w.nameSpace}.${w.name}`]) acc[`${w.nameSpace}.${w.name}`] = [];
          acc[`${w.nameSpace}.${w.name}`].push(w.version);
          return acc;
        }, {}),
        lastRegistered: new Date(),
        registrationErrors: 0
      };

      return {
        workflows: allWorkflows,
        stats
      };
    } catch (error) {
      this.context.log('Error getting workflow registry', { error }, 'error');
      throw error;
    }
  }

  async getWorkflowWithId(id: string): Promise<RegisteredWorkflow> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const workflow = workflowRunner?.getWorkflowWithId(id) as any as RegisteredWorkflow;
      
      // A workflow the caller may not view is reported exactly like an unknown one.
      if (!workflow || !(await this.isPermitted('view', workflow as any))) {
        if (workflow) await this.auditRefusal('read', 'view', workflow);
        throw new Error(`Workflow with ID ${id} not found`);
      }

      // Get instances directly using the workflow ID
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      const workflowInstances = lifecycleManager?.getInstancesByWorkflowId(id) || [];
      
      const stats = {
        totalExecutions: workflowInstances.length,
        successfulExecutions: workflowInstances.filter((i: any) => i.status === 'COMPLETED' || i.status === 'completed').length,
        failedExecutions: workflowInstances.filter((i: any) => i.status === 'FAILED' || i.status === 'failed').length,
        averageExecutionTime: 0 // TODO: Calculate from instances
      };

      return {
        ...workflow,
        instances: workflowInstances,
        statistics: stats
      };
    } catch (error) {
      this.context.log('Error getting workflow by ID', { error }, 'error');
      throw error;
    }
  }

  async getWorkflow(nameSpace: string, name: string): Promise<RegisteredWorkflow> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      // The newest version the caller may view; one they may not view is
      // reported exactly like an unknown one.
      const workflow = await this.findViewableWorkflowByName(workflowRunner, nameSpace, name, undefined, 'read') as RegisteredWorkflow;
      
      if (!workflow) {
        throw new Error(`Workflow ${nameSpace}.${name} not found`);
      }

      // Get additional details
      const instances = await this.getWorkflowInstances({ name: name, nameSpace });
      const stats = {
        totalExecutions: instances.instances?.length || 0,
        successfulExecutions: instances.instances?.filter((i: any) => i.status === 'COMPLETED')?.length || 0,
        failedExecutions: instances.instances?.filter((i: any) => i.status === 'FAILED')?.length || 0,
        averageExecutionTime: 0 // TODO: Calculate from instances
      };

      return {
        ...workflow,
        instances: instances.instances || [],
        statistics: stats
      };
    } catch (error) {
      this.context.log('Error getting workflow', { error }, 'error');
      throw error;
    }
  }

  /**
   * Load and parse a YAML workflow definition from the workflow's registered location.
   * Always returns a result – check loadStatus and errors for failure details.
   *
   * A user-owned definition (registry origin `user`, WP-31) has no file: its
   * source and designer sidecar come from the definition store, for the exact
   * version the registry entry was built from, and `sourceType` is `USER`.
   */
  async getWorkflowYamlDefinition(
    nameSpace: string,
    name: string,
    version?: string
  ): Promise<IYamlWorkflowDefinitionResult> {
    const { readFileSync, existsSync } = await import('fs');
    const path = await import('path');
    const yaml = await import('js-yaml');
    const deps = { existsSync, path, readFileSync, yaml };

    const errors: IYamlLoadError[] = [];
    let yamlSource: string | undefined;
    let resolvedFilePath: string | null = null;
    let resolvedSourceType: WorkflowSourceType = 'MODULE';
    let parsed: any;
    let storedDesigner: string | null = null;

    const workflow = await this.yamlStageRegistryLookup(nameSpace, name, version, errors);
    let loadStatus = this.yamlRegistryStatus(workflow, nameSpace, name, errors);

    // Same test as isUserOwnedWorkflowEntry (workflow/definitions/userWorkflowEntry.ts).
    if (loadStatus === 'SUCCESS' && workflow?.origin === 'user') {
      await this.userWorkflows().auditRegisteredSourceRead(workflow);
      const stored = await this.yamlStageStoreRead(workflow, errors, deps);
      yamlSource = stored.yamlSource;
      parsed = stored.parsed;
      storedDesigner = stored.designer;
      resolvedSourceType = 'USER';
      loadStatus = stored.loadStatus;
    } else if (loadStatus === 'SUCCESS') {
      const resolved = this.yamlStageFileResolve(workflow, nameSpace, name, version, errors, deps);
      resolvedFilePath = resolved.filePath;
      resolvedSourceType = resolved.sourceType;

      if (resolvedFilePath) {
        const rp = this.yamlStageReadAndParse(resolvedFilePath, nameSpace, name, errors, deps);
        yamlSource = rp.yamlSource;
        parsed = rp.parsed;
        loadStatus = rp.loadStatus;
      } else {
        loadStatus = 'NOT_FOUND';
      }
    }

    const hasErrors = errors.length > 0;
    if (hasErrors) {
      const isWarning = loadStatus === 'SUCCESS';
      this.context.log(
        `YAML workflow definition load for ${nameSpace}.${name} completed with status=${loadStatus}`,
        { errors },
        isWarning ? 'warn' : 'error'
      );
    }

    const steps = parsed?.steps || [];
    if (steps.length > 0) {
      if (!steps.some((s: any) => s.type === 'start' || s.id === '__start__')) {
        steps.unshift({
          id: '__start__',
          name: 'Start',
          type: 'start',
        });
      }
      if (!steps.some((s: any) => s.type === 'end' || s.id === '__end__')) {
        steps.push({
          id: '__end__',
          name: 'End',
          type: 'end',
        });
      }
    }

    const result = {
      nameSpace: parsed?.nameSpace || nameSpace,
      name: parsed?.name || name,
      version: parsed?.version || version || workflow?.version || '1.0.0',
      description: parsed?.description,
      author: parsed?.author,
      tags: parsed?.tags,
      inputs: parsed?.inputs,
      outputs: parsed?.outputs,
      variables: parsed?.variables,
      metadata: parsed?.metadata,
      steps,
      // Back-compat default: embedded designer (legacy YAML). Overridden below by
      // the sibling .design.yaml when present.
      designer: parsed?.metadata?.designer || null,
      yamlSource,
      sourceType: resolvedSourceType,
      location: resolvedFilePath ?? undefined,
      loadStatus,
      errors: hasErrors ? errors : undefined,
    };

    // A user-owned definition keeps its designer sidecar in the store.
    if (storedDesigner) {
      try {
        const designParsed: any = yaml.load(storedDesigner);
        if (designParsed?.designer) result.designer = designParsed.designer;
        if (designParsed?.steps && result.steps?.length) {
          reattachDesigner(result.steps, designParsed.steps);
        }
      } catch (err) {
        this.context.log(
          `Failed to merge the stored designer sidecar for ${nameSpace}.${name}: ${err instanceof Error ? err.message : String(err)}`,
          { err },
          'warn'
        );
      }
    }

    // Merge the sibling <name>.design.yaml back into the response so the designer
    // receives the same shape (workflow-level `designer` + per-step `designer`).
    if (resolvedFilePath) {
      try {
        const dir = path.dirname(resolvedFilePath);
        // saveWorkflowDefinition writes the sidecar as `<name>.design.yaml`. Derive
        // the path from the workflow name (canonical) rather than the resolved YAML
        // basename, which may carry a source-file prefix (e.g. 01-EngineHello.yaml
        // from module provisioning). Fall back to the basename-derived path.
        const candidates = [
          path.join(dir, `${result.name}.design.yaml`),
          resolvedFilePath.replace(/\.(ya?ml)$/i, '.design.yaml'),
        ];
        const designPath = candidates.find((p) => p !== resolvedFilePath && existsSync(p));
        if (designPath) {
          const designParsed: any = yaml.load(readFileSync(designPath, 'utf8'));
          const connectionCount = designParsed?.designer?.connections?.length || 0;
          const stepCount = Object.keys(designParsed?.steps || {}).length;
          this.context.log(
            `[WorkflowDesigner Load] Merging designer sidecar for ${nameSpace}.${name}: ` +
            `found ${connectionCount} connections, ${stepCount} step positions in ${designPath}`,
            { nameSpace, name, connectionCount, stepCount, designPath },
            'info'
          );
          if (designParsed?.designer) result.designer = designParsed.designer;
          if (designParsed?.steps && result.steps?.length) {
            reattachDesigner(result.steps, designParsed.steps);
          }
        } else {
          this.context.log(
            `[WorkflowDesigner Load] No designer sidecar found for ${nameSpace}.${name} (checked: ${candidates.join(', ')})`,
            { nameSpace, name },
            'info'
          );
        }
      } catch (err) {
        this.context.log(
          `Failed to merge designer sidecar for ${nameSpace}.${name}: ${err instanceof Error ? err.message : String(err)}`,
          { err },
          'warn'
        );
      }
    }

    return result;
  }

  /** Stage 1 – look up the workflow in the runner registry. */
  private async yamlStageRegistryLookup(
    nameSpace: string,
    name: string,
    version: string | undefined,
    errors: IYamlLoadError[]
  ): Promise<any> {
    try {
      const runner = await this.getWorkflowRunner();
      if (!runner) return null;
      // Prefer the exact-version registration when available, fall back to any
      // matching name. Only registrations the caller may view count: one they
      // may not view yields NOT_FOUND, the same as an unknown workflow.
      const exact = version ? await this.findViewableWorkflowByName(runner, nameSpace, name, version) : null;
      return exact ?? (await this.findViewableWorkflowByName(runner, nameSpace, name, undefined, 'read_source')) ?? null;
    } catch (err) {
      errors.push({
        stage: 'REGISTRY',
        message: err instanceof Error ? err.message : String(err),
        code: 'RUNNER_UNAVAILABLE',
      });
      return null;
    }
  }

  /**
   * Stage 2–4 for a user-owned definition: read the published version the
   * registry entry was built from out of the definition store, and parse it.
   * A version that is no longer published (disabled or deleted since) is
   * NOT_FOUND.
   */
  private async yamlStageStoreRead(
    workflow: any,
    errors: IYamlLoadError[],
    deps: { yaml: typeof import('js-yaml') }
  ): Promise<{ yamlSource: string | undefined; parsed: any; designer: string | null; loadStatus: YamlLoadStatus }> {
    const { nameSpace, name, version } = workflow;
    let record: any = null;
    try {
      const runner = await this.getWorkflowRunner();
      const definitions = runner?.getUserDefinitions?.();
      if (!definitions) throw new Error('User-owned workflow definitions are turned off on this server');
      record = await definitions.readPublished(nameSpace, name, version);
    } catch (err) {
      errors.push({ stage: 'FILE_READ', message: err instanceof Error ? err.message : String(err), code: 'STORE_READ_ERROR' });
      return { yamlSource: undefined, parsed: null, designer: null, loadStatus: 'IO_ERROR' };
    }
    if (!record) {
      errors.push({
        stage: 'FILE_READ',
        message: `${nameSpace}.${name}@${version} is no longer published`,
        code: 'DEFINITION_NOT_PUBLISHED',
      });
      return { yamlSource: undefined, parsed: null, designer: null, loadStatus: 'NOT_FOUND' };
    }
    const yamlSource = typeof record.yaml === 'string' ? record.yaml : '';
    const parsed = this.yamlStageParse(yamlSource, nameSpace, name, errors, deps);
    return {
      yamlSource,
      parsed,
      designer: typeof record.designer === 'string' && record.designer.trim() ? record.designer : null,
      loadStatus: parsed == null ? 'PARSE_ERROR' : 'SUCCESS',
    };
  }

  /** Validate registry result and return initial load status. */
  private yamlRegistryStatus(
    workflow: any,
    nameSpace: string,
    name: string,
    errors: IYamlLoadError[]
  ): YamlLoadStatus {
    if (!workflow) {
      errors.push({ stage: 'REGISTRY', message: `Workflow ${nameSpace}.${name} not found in registry`, code: 'WORKFLOW_NOT_FOUND' });
      return 'NOT_FOUND';
    }
    if (workflow.workflowType !== 'YAML') {
      errors.push({
        stage: 'REGISTRY',
        message: `Workflow ${nameSpace}.${name} is a ${workflow.workflowType || 'CODE'} workflow and does not have a YAML definition`,
        code: 'NOT_YAML_WORKFLOW',
      });
      return 'REGISTRY_ERROR';
    }
    return 'SUCCESS';
  }

  /** Stage 2 – resolve the YAML file path. Returns null filePath on failure. */
  private yamlStageFileResolve(
    workflow: any,
    nameSpace: string,
    name: string,
    version: string | undefined,
    errors: IYamlLoadError[],
    deps: { existsSync: (p: string) => boolean; path: typeof import('path') }
  ): { filePath: string | null; sourceType: WorkflowSourceType } {
    try {
      const resolvedPath = this.resolveWorkflowYamlPath(
        workflow.location,
        nameSpace,
        name,
        version || workflow.version,
        deps
      );
      if (!resolvedPath.filePath || !deps.existsSync(resolvedPath.filePath)) {
        const searched = resolvedPath.searchedPaths?.join(', ') || '(none)';
        errors.push({ stage: 'FILE_RESOLVE', message: `YAML file for ${nameSpace}.${name} not found. Searched: ${searched}`, code: 'FILE_NOT_FOUND' });
        return { filePath: null, sourceType: 'MODULE' };
      }
      return { filePath: resolvedPath.filePath, sourceType: resolvedPath.sourceType };
    } catch (err) {
      errors.push({ stage: 'FILE_RESOLVE', message: err instanceof Error ? err.message : String(err), code: 'RESOLVE_ERROR' });
      return { filePath: null, sourceType: 'MODULE' };
    }
  }

  /** Stage 3 – read file content. Returns undefined on failure. */
  private yamlStageFileRead(
    filePath: string,
    errors: IYamlLoadError[],
    deps: { readFileSync: (p: string, enc: string) => string }
  ): string | undefined {
    try {
      return deps.readFileSync(filePath, 'utf8');
    } catch (err) {
      errors.push({ stage: 'FILE_READ', message: err instanceof Error ? err.message : String(err), code: 'READ_ERROR' });
      return undefined;
    }
  }

  /** Stage 4 – parse YAML text into an object. Returns null on failure. */
  private yamlStageParse(
    source: string,
    nameSpace: string,
    name: string,
    errors: IYamlLoadError[],
    deps: { yaml: typeof import('js-yaml') }
  ): any {
    try {
      const parsed = deps.yaml.load(source);
      if (!parsed || typeof parsed !== 'object') {
        errors.push({ stage: 'PARSE', message: `Parsed YAML for ${nameSpace}.${name} is not an object (got ${typeof parsed})`, code: 'NOT_AN_OBJECT' });
        return null;
      }
      return parsed;
    } catch (err: any) {
      const line = err?.mark?.line == null ? undefined : (err.mark.line as number) + 1;
      const column = err?.mark?.column == null ? undefined : (err.mark.column as number) + 1;
      errors.push({
        stage: 'PARSE',
        message: err instanceof Error ? err.message : String(err),
        code: 'YAML_PARSE_ERROR',
        line,
        column,
      });
      return null;
    }
  }

  /** Stage 3+4 combined – read file then parse. Returns { yamlSource, parsed, loadStatus }. */
  private yamlStageReadAndParse(
    filePath: string,
    nameSpace: string,
    name: string,
    errors: IYamlLoadError[],
    deps: { readFileSync: (p: string, enc: string) => string; yaml: typeof import('js-yaml') }
  ): { yamlSource: string | undefined; parsed: any; loadStatus: YamlLoadStatus } {
    const yamlSource = this.yamlStageFileRead(filePath, errors, deps);
    if (yamlSource == null) {
      return { yamlSource: undefined, parsed: null, loadStatus: 'IO_ERROR' };
    }
    const parsed = this.yamlStageParse(yamlSource, nameSpace, name, errors, deps);
    return { yamlSource, parsed, loadStatus: parsed == null ? 'PARSE_ERROR' : 'SUCCESS' };
  }

  /**
   * Resolve the file path for a YAML workflow definition.
   * 
   * Search order:
   * 1. If location is an absolute path, use it directly
   * 2. Workflow catalog: $REACTORY_DATA/workflows/catalog/<nameSpace>/<name>/<version>/<name>.yaml
   * 3. The location as a relative path from the server root
   */
  /**
   * Infer the workflow source type based on the file path.
   */
  private inferSourceType(filePath: string): WorkflowSourceType {
    const reactoryData = process.env.REACTORY_DATA || '';
    if (filePath.includes(reactoryData + '/workflows/catalog')) {
      return 'CATALOG';
    }
    if (filePath.includes('/home/') || filePath.includes('/Users/')) {
      return 'USER';
    }
    return 'MODULE';
  }

  /**
   * Search the workflow catalog directory for a YAML file.
   */
  private searchCatalog(
    reactoryData: string,
    nameSpace: string,
    name: string,
    version: string,
    deps: { existsSync: (p: string) => boolean; path: typeof import('path') }
  ): { filePath: string | null; searchedPaths: string[] } {
    const { existsSync, path } = deps;
    const searchedPaths: string[] = [];
    const yamlExtensions = ['.yaml', '.yml'];

    // Alternate filename: PascalCase → kebab-case
    // e.g. ProcessDirectMessages → process-direct-messages
    const kebabName = name
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/([a-z\d])([A-Z])/g, '$1-$2')
      .toLowerCase();
    const filenames = kebabName !== name.toLowerCase()
      ? [name, kebabName]
      : [name];

    // With version directory
    for (const fname of filenames) {
      for (const ext of yamlExtensions) {
        const catalogPath = path.join(
          reactoryData, 'workflows', 'catalog',
          nameSpace, name, version, `${fname}${ext}`
        );
        searchedPaths.push(catalogPath);
        if (existsSync(catalogPath)) {
          return { filePath: catalogPath, searchedPaths };
        }
      }
    }

    // Without version directory
    for (const fname of filenames) {
      for (const ext of yamlExtensions) {
        const catalogPath = path.join(
          reactoryData, 'workflows', 'catalog',
          nameSpace, name, `${fname}${ext}`
        );
        searchedPaths.push(catalogPath);
        if (existsSync(catalogPath)) {
          return { filePath: catalogPath, searchedPaths };
        }
      }
    }

    return { filePath: null, searchedPaths };
  }

  /**
   * Resolve the file path for a YAML workflow definition.
   *
   * Search order:
   * 1. If location is an absolute path, use it directly
   * 2. Workflow catalog: $REACTORY_DATA/workflows/catalog/<nameSpace>/<name>/<version>/<name>.yaml
   * 3. The location as a relative path from the server root
   */
  private resolveWorkflowYamlPath(
    location: string | undefined,
    nameSpace: string,
    name: string,
    version: string,
    deps: { existsSync: (p: string) => boolean; path: typeof import('path') }
  ): { filePath: string | null; sourceType: WorkflowSourceType; searchedPaths?: string[] } {
    const { existsSync, path } = deps;
    const searchedPaths: string[] = [];

    // Normalise legacy "yaml:<ns>.<name>@<ver>/<filename>" URIs – the file won't
    // be present at the raw URI string; rely on the catalog search below.
    const isLegacyYamlUri = location?.startsWith('yaml:');

    // 1. Explicit absolute path from the workflow registration.
    //    Only use it when the path already corresponds to the requested version.
    //    If a specific version was requested and the registered location points to
    //    a different version directory, fall through to the catalog search (Step 2)
    //    so the correct versioned file is returned.
    if (location && !isLegacyYamlUri && path.isAbsolute(location)) {
      searchedPaths.push(location);
      if (existsSync(location)) {
        const locationMatchesVersion = !version || location.split(path.sep).includes(version);
        if (locationMatchesVersion) {
          return { filePath: location, sourceType: this.inferSourceType(location) };
        }
        // Location exists but is for a different version – fall through to catalog
      }
    }

    // 2. Workflow catalog ($REACTORY_DATA/workflows/catalog/…)
    //    This is populated at startup by syncYamlWorkflowDefinitions().
    const reactoryData = process.env.REACTORY_DATA;
    if (reactoryData) {
      const catalogResult = this.searchCatalog(reactoryData, nameSpace, name, version, deps);
      searchedPaths.push(...catalogResult.searchedPaths);
      if (catalogResult.filePath) {
        return { filePath: catalogResult.filePath, sourceType: 'CATALOG' };
      }
    }

    // 3. Relative path from server root (only when a real relative path was given)
    if (location && !isLegacyYamlUri) {
      const serverRoot = process.env.REACTORY_SERVER || process.cwd();
      const relativePath = path.resolve(serverRoot, location);
      searchedPaths.push(relativePath);
      if (existsSync(relativePath)) {
        return { filePath: relativePath, sourceType: 'MODULE' };
      }
    }

    return { filePath: null, sourceType: 'MODULE', searchedPaths };
  }

  // Workflow Instances
  async getWorkflowInstances(filter?: IInstanceFilterInput, pagination?: IPaginationInput): Promise<IPaginatedInstances> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      let instances: IWorkflowInstance[] = [];
      if (filter?.id) { 
        instances = await lifecycleManager?.getInstancesByWorkflowId(filter.id) || [];
      } else {
        instances = await lifecycleManager?.getAllWorkflowInstances() || [];
      }
      instances = await this.runAccess().filter(RUN_READ, instances);
      // Apply additional filters
      if (filter) {
        instances = instances.filter((instance: any) => {
          if (filter.name && instance.workflowName !== filter.name) return false; // Note: filter.name maps to workflowName
          if (filter.nameSpace && instance.nameSpace !== filter.nameSpace) return false;
          if (filter.status && instance.status !== filter.status) return false;
          if (filter.createdBy && instance.createdBy !== filter.createdBy) return false;
          if (filter.startTimeFrom && new Date(instance.startTime) < new Date(filter.startTimeFrom)) return false;
          if (filter.startTimeTo && new Date(instance.startTime) > new Date(filter.startTimeTo)) return false;
          return true;
        });
      }

      // Apply pagination
      const page = pagination?.page || 1;
      const limit = pagination?.limit || 10;
      const startIndex = (page - 1) * limit;
      const endIndex = startIndex + limit;
      
      const paginatedInstances = instances.slice(startIndex, endIndex);
      const total = instances.length;
      const pages = Math.ceil(total / limit);

      return {
        instances: paginatedInstances,
        pagination: {
          page,
          pages,
          limit,
          total
        }
      };
    } catch (error) {
      this.context.log('Error getting workflow instances', { error }, 'error');
      throw error;
    }
  }

  async getWorkflowInstance(instanceId: string): Promise<IWorkflowInstance> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();

      // In-memory instances (legacy / lifecycle-manager-tracked) win.
      const inMemory = lifecycleManager?.getWorkflowInstance(instanceId);
      if (inMemory) {
        if (await this.runAccess().can(RUN_READ, inMemory)) return inMemory;
        throw runNotFound(instanceId);
      }

      // Engine instances (every YAML workflow, including ProcessAITicket) are
      // never registered with the lifecycle manager — it only tracks instances it
      // created itself. Reading the in-memory map alone therefore made the
      // `workflowInstance` query throw for exactly the runs this platform
      // executes, and would have made the terminationReason / lastActivity /
      // salvage fields permanently null. Hydrate the persisted instance through
      // the history read path (the one that carries those fields) instead.
      const persisted = await lifecycleManager?.getWorkflowHistoryById(instanceId);
      if (!persisted || !(await this.runAccess().can(RUN_READ, persisted))) {
        throw new Error(`Workflow instance ${instanceId} not found`);
      }

      const data = (persisted.data || {}) as Record<string, any>;
      return {
        id: persisted.id,
        workflowDefinitionId: persisted.workflowDefinitionId,
        version: persisted.version,
        // Numeric engine status: the GraphQL instanceStatus resolver maps it.
        status: persisted.status,
        createTime: persisted.createTime,
        completeTime: persisted.completeTime,
        startTime: persisted.createTime,
        endTime: persisted.completeTime,
        duration: persisted.duration,
        input: data.inputs ?? null,
        output: data.outputs ?? null,
        steps: persisted.executionPointers || [],
        terminationReason: persisted.terminationReason ?? null,
        lastActivity: persisted.lastActivity ?? null,
        salvage: persisted.salvage ?? null,
      } as unknown as IWorkflowInstance;
    } catch (error) {
      this.context.log('Error getting workflow instance', { error }, 'error');
      throw error;
    }
  }

  /**
   * @param options.origin How the run was started, for server callers that know
   *   better than `manual` (another workflow passes `{ kind: 'workflow',
   *   parentInstanceId }`). The run's identity is always this service's context.
   * @param options.parentAuthority For a start by another run: that run's
   *   authority, as the engine gave it to the step. When it is a shared run,
   *   every owner whose authority bounds it must also be allowed to start the
   *   workflow (`sharedRunStarts.ts`), and the new run is a shared run too.
   *
   * The result names the version that was started.
   */
  async startWorkflow(
    workflowId: string,
    input?: IWorkflowExecutionInput,
    options?: { origin?: IWorkflowRunOrigin; parentAuthority?: unknown },
  ): Promise<IWorkflowInstance> {
    try {
      const workflowRunner = await this.getWorkflowRunner();

      // Parse workflow ID: format is "namespace.name@version"
      // Example: "core.CleanCacheWorkflow@1.0.0"
      const atIndex = workflowId.lastIndexOf('@');
      const version = atIndex > -1 ? workflowId.substring(atIndex + 1) : '1.0.0';

      // The caller must be allowed to start the workflow the runner will start.
      await this.assertMayStart(workflowRunner, workflowId, version);

      // A start by a shared run may reach only certain targets, and is bounded
      // by the owners whose workflows it runs.
      const target = findStartTarget((workflowRunner?.getRegisteredWorkflows() || []) as any[], workflowId);
      const parentAuthority = normaliseRunAuthority(options?.parentAuthority);
      if (parentAuthority?.shared) {
        const access = this.getWorkflowAccess();
        // Only user-owned workflows, and platform workflows marked to be
        // started from shared runs, decided on the entry that would run.
        await assertSharedRunMayStartTarget({
          workflowId,
          version,
          target,
          starterMayView: (entry) => access.can('view', workflowAccessResource(entry)),
        });
        await assertOwnersMayStart({
          workflowId,
          resource: target ? workflowAccessResource(target) : unregisteredWorkflowResource(workflowId),
          owners: parentAuthority.owners,
          mayExecute: (resource, principal) => access.can('execute', resource, principal),
        });
      }
      // The version that runs: the registered entry the runner starts for this id.
      const startedVersion = target?.version ? String(target.version) : version;
    
      // Pass the full workflow ID (with namespace) to the runner
      const origin = options?.origin ?? { kind: 'manual' as const };
      const instanceId = parentAuthority?.shared
        ? await workflowRunner?.startWorkflow(workflowId, version, input, this.context, undefined, origin, { parentAuthority })
        : await workflowRunner?.startWorkflow(workflowId, version, input, this.context, undefined, origin);

      // Try the lifecycle manager first — populated for YAML workflows.
      const lmInstance = workflowRunner?.getWorkflowInstance(instanceId);
      if (lmInstance) {
        return { ...lmInstance, version: startedVersion } as IWorkflowInstance;
      }

      // For workflow-es engine instances the LifecycleManager is never informed,
      // so construct a minimal response from what we know.
      return {
        id: instanceId,
        workflowId,
        version: startedVersion,
        status: WorkflowStatus.RUNNING,
        priority: WorkflowPriority.NORMAL,
        startedAt: new Date(),
        updatedAt: new Date(),
        dependencies: [],
        dependents: [],
        cleanupTasks: [],
        resourceUsage: { memory: 0, cpu: 0, disk: 0 },
      };
    } catch (error) {
      this.context.log('Error starting workflow', { error, workflowId, input }, 'error');
      throw error;
    }
  }

  async pauseWorkflowInstance(instanceId: string): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      await this.runAccess().assertControl(workflowRunner?.getLifecycleManager(), instanceId);
      await workflowRunner?.pauseWorkflowInstance(instanceId);
      
      return {
        success: true,
        message: `Workflow instance ${instanceId} paused successfully`
      };
    } catch (error) {
      this.context.log('Error pausing workflow instance', { error, instanceId }, 'error');
      return {
        success: false,
        message: `Failed to pause workflow instance: ${error.message}`
      };
    }
  }

  async resumeWorkflowInstance(instanceId: string): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      await this.runAccess().assertControl(workflowRunner?.getLifecycleManager(), instanceId);
      await workflowRunner?.resumeWorkflowInstance(instanceId);
      
      return {
        success: true,
        message: `Workflow instance ${instanceId} resumed successfully`
      };
    } catch (error) {
      this.context.log('Error resuming workflow instance', { error, instanceId }, 'error');
      return {
        success: false,
        message: `Failed to resume workflow instance: ${error.message}`
      };
    }
  }

  async cancelWorkflowInstance(instanceId: string, reason?: string): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      await this.runAccess().assertControl(workflowRunner?.getLifecycleManager(), instanceId);
      // `reason` is persisted as the instance's termination reason
      // (code: cancelled). Without it a cancelled run was indistinguishable from
      // a crash in the history view. Kept as a one-argument call when no reason is
      // supplied so existing callers/mocks see the unchanged signature.
      if (reason) {
        await workflowRunner?.cancelWorkflowInstance(instanceId, reason);
      } else {
        await workflowRunner?.cancelWorkflowInstance(instanceId);
      }
      
      return {
        success: true,
        message: `Workflow instance ${instanceId} cancelled successfully`
      };
    } catch (error) {
      this.context.log('Error cancelling workflow instance', { error, instanceId }, 'error');
      return {
        success: false,
        message: `Failed to cancel workflow instance: ${error.message}`
      };
    }
  }

  /**
   * Record worktree salvage facts for a terminated run.
   *
   * The engine deliberately knows nothing about git: the workflow that owns the
   * worktree reports { path, branch, headSha, dirty, changedFileCount } and the
   * engine persists it and refuses to let the instance be deleted until the
   * record is resolved. See WorkflowInstanceLifecycleRecorder.
   */
  async recordWorkflowSalvage(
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
  ): Promise<IWorkflowOperationResult> {
    try {
      if (!instanceId) {
        return { success: false, message: 'instanceId is required' };
      }
      if (!input || !input.worktreePath) {
        return { success: false, message: 'worktreePath is required to record salvage' };
      }
      const workflowRunner = await this.getWorkflowRunner();
      await this.runAccess().assertControl(workflowRunner?.getLifecycleManager(), instanceId);
      const record = await workflowRunner?.recordWorktreeSalvage(instanceId, input);
      if (!record) {
        return { success: false, message: `Could not record salvage for instance ${instanceId}` };
      }
      return {
        success: true,
        message: `Recorded salvage for instance ${instanceId}`,
        data: record,
      };
    } catch (error) {
      this.context.log('Error recording workflow salvage', { error, instanceId }, 'error');
      return {
        success: false,
        message: `Failed to record salvage: ${error.message}`,
      };
    }
  }

  /**
   * Resolve a salvage record so the instance can be cleaned up: a commit that
   * preserved the work, a published merge, or an explicit acknowledgement.
   */
  async acknowledgeWorkflowSalvage(
    instanceId: string,
    input: {
      acknowledgedBy?: string;
      note?: string;
      salvageSha?: string;
      publishedSha?: string;
    } = {},
  ): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      await this.runAccess().assertControl(workflowRunner?.getLifecycleManager(), instanceId);
      const record = await workflowRunner?.acknowledgeWorktreeSalvage(instanceId, input);
      if (!record) {
        return { success: false, message: `No salvage record found for instance ${instanceId}` };
      }
      return {
        success: true,
        message: `Salvage acknowledged for instance ${instanceId}`,
        data: record,
      };
    } catch (error) {
      this.context.log('Error acknowledging workflow salvage', { error, instanceId }, 'error');
      return {
        success: false,
        message: `Failed to acknowledge salvage: ${error.message}`,
      };
    }
  }

  // ============================================
  // Workflow Events (signal / continue waiting steps)
  // ============================================

  /**
   * Publish an event into the workflow engine, resuming any step suspended on
   * `(eventName, eventKey)`.
   *
   * @param tenantId - Tenant that owns the waiting instance. Defaults to the calling
   *   context's partner key, which is what instances are started under. Pass it
   *   explicitly when publishing for another tenant's instance (a background
   *   sweeper running under the system context must do this, otherwise the engine's
   *   tenant-scoped subscription match silently drops the event).
   */
  async publishWorkflowEvent(
    eventName: string,
    eventKey: string,
    eventData?: any,
    tenantId?: string
  ): Promise<IWorkflowOperationResult> {
    try {
      if (!eventName || !eventKey) {
        return { success: false, message: 'publishWorkflowEvent requires both eventName and eventKey' };
      }
      const workflowRunner = await this.getWorkflowRunner();
      // A task's own user completing it publishes into the task's run, wherever
      // that run belongs (see taskEventTenant.ts).
      const taskTenant = tenantId
        ? null
        : await taskEventTenant(this.context, eventName, eventKey, workflowRunner?.getLifecycleManager());
      const effectiveTenant = tenantId || taskTenant || (this.context?.partner as any)?.key || undefined;
      // Otherwise an event wakes the steps waiting on it in one tenant: the
      // caller's own client, unless they hold a platform role.
      if (!taskTenant && !(await this.runAccess().mayPublishTo(effectiveTenant))) {
        return { success: false, message: 'Failed to publish event: events can be published only to your own client' };
      }
      await workflowRunner?.publishEvent(eventName, eventKey, eventData ?? {}, undefined, effectiveTenant);
      return {
        success: true,
        message: `Published event '${eventName}' (key: ${eventKey})`,
        data: { eventName, eventKey, tenantId: effectiveTenant ?? null },
      };
    } catch (error) {
      this.context.log('Error publishing workflow event', { error, eventName, eventKey }, 'error');
      return { success: false, message: `Failed to publish event: ${error.message}` };
    }
  }

  async signalWorkflowInstance(
    instanceId: string,
    eventData?: any,
    stepId?: string
  ): Promise<IWorkflowOperationResult> {
    try {
      // getWorkflowHistoryById answers null for a run the caller may not see.
      const instance = await this.getWorkflowHistoryById(instanceId);
      if (!instance || !(await this.runAccess().can(RUN_CONTROL, instance))) {
        return { success: false, message: `Workflow instance not found: ${instanceId}` };
      }

      // A step waiting for an event has an eventName set and has not yet had that
      // event published/consumed. Optionally narrow to a single step.
      const waiting = (instance.executionPointers || []).filter((p) => {
        const isWaiting = !!p.eventName && !p.eventPublished;
        if (!isWaiting) return false;
        if (!stepId) return true;
        return p.stepName === stepId || String(p.stepId) === stepId;
      });

      if (waiting.length === 0) {
        return {
          success: false,
          message: stepId
            ? `No step waiting for an event matched '${stepId}' on instance ${instanceId}`
            : `Instance ${instanceId} has no steps waiting for an event`,
        };
      }

      const workflowRunner = await this.getWorkflowRunner();
      const signalled: Array<{ stepName: string | null; eventName: string; eventKey: string }> = [];
      // Publish under the INSTANCE's tenant: the engine matches subscriptions by
      // tenant, so signalling a tenant instance from another context (or from the
      // system context) would otherwise be dropped without waking anything.
      const instanceTenant = (instance as any).tenantId || undefined;

      for (const p of waiting) {
        // The correlation key defaults to the instance id when the engine did
        // not record an explicit event key (the common single-waiter case).
        const eventKey = p.eventKey || instanceId;
        await workflowRunner?.publishEvent(
          p.eventName as string,
          eventKey,
          eventData ?? {},
          undefined,
          instanceTenant
        );
        signalled.push({ stepName: p.stepName ?? null, eventName: p.eventName as string, eventKey });
      }

      return {
        success: true,
        message: `Signalled ${signalled.length} waiting step(s) on instance ${instanceId}`,
        data: { instanceId, signalled },
      };
    } catch (error) {
      this.context.log('Error signalling workflow instance', { error, instanceId, stepId }, 'error');
      return { success: false, message: `Failed to signal workflow instance: ${error.message}` };
    }
  }

  // ============================================
  // Workflow History (MongoDB Persistence)
  // ============================================

  /**
   * Get paginated workflow history from MongoDB
   * @param filter - Filter options for querying workflow history
   * @param pagination - Pagination options
   * @returns Paginated workflow history
   */
  async getWorkflowHistory(
    filter?: IWorkflowHistoryFilter,
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      const scope = await this.runAccess().listScope();
      if (!scope) return emptyHistoryPage(pagination);
      
      return await lifecycleManager.getWorkflowHistory(filter, pagination, scope);
    } catch (error) {
      this.context.log('Error getting workflow history', { error, filter, pagination }, 'error');
      throw error;
    }
  }

  /**
   * Get a single workflow history item by instance ID
   * @param instanceId - The workflow instance ID
   * @returns The workflow history item or null if not found
   */
  async getWorkflowHistoryById(instanceId: string): Promise<IWorkflowHistoryItem | null> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      
      const run = await lifecycleManager.getWorkflowHistoryById(instanceId);
      // A run the caller may not see is answered for as an unknown one.
      return run && (await this.runAccess().can(RUN_READ, run)) ? run : null;
    } catch (error) {
      this.context.log('Error getting workflow history by ID', { error, instanceId }, 'error');
      throw error;
    }
  }

  /**
   * Get workflow history by workflow definition ID
   * @param workflowDefinitionId - The workflow definition ID (e.g., 'core.CleanCacheWorkflow@1.0.0')
   * @param pagination - Pagination options
   * @returns Paginated workflow history
   */
  async getWorkflowHistoryByDefinitionId(
    workflowDefinitionId: string,
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      const scope = await this.runAccess().listScope();
      if (!scope) return emptyHistoryPage(pagination);
      
      return await lifecycleManager.getWorkflowHistoryByDefinitionId(workflowDefinitionId, pagination, scope);
    } catch (error) {
      this.context.log('Error getting workflow history by definition ID', { error, workflowDefinitionId }, 'error');
      throw error;
    }
  }

  /**
   * Get workflow history by status
   * @param status - The status or array of statuses to filter by
   * @param pagination - Pagination options
   * @returns Paginated workflow history
   */
  async getWorkflowHistoryByStatus(
    status: WorkflowESStatus | WorkflowESStatus[],
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      const scope = await this.runAccess().listScope();
      if (!scope) return emptyHistoryPage(pagination);
      
      return await lifecycleManager.getWorkflowHistoryByStatus(status, pagination, scope);
    } catch (error) {
      this.context.log('Error getting workflow history by status', { error, status }, 'error');
      throw error;
    }
  }

  /**
   * Get workflow execution statistics from MongoDB
   * @returns Workflow execution statistics including counts by status and by workflow definition
   */
  async getWorkflowExecutionStats(): Promise<IWorkflowExecutionStats> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      // Counted over the caller's client only.
      const scope = await this.runAccess().listScope();
      if (!scope) return emptyInstanceStatsSnapshot().stats;
      
      return await lifecycleManager.getWorkflowExecutionStats({ tenantId: scope.tenantId });
    } catch (error) {
      this.context.log('Error getting workflow execution stats', { error }, 'error');
      throw error;
    }
  }

  /**
   * Search workflow history with text search
   * @param searchTerm - The search term to match against workflow definition ID, description, or instance ID
   * @param pagination - Pagination options
   * @returns Paginated workflow history
   */
  async searchWorkflowHistory(
    searchTerm: string,
    pagination?: IWorkflowHistoryPagination
  ): Promise<IPaginatedWorkflowHistory> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      const scope = await this.runAccess().listScope();
      if (!scope) return emptyHistoryPage(pagination);
      
      return await lifecycleManager.searchWorkflowHistory(searchTerm, pagination, scope);
    } catch (error) {
      this.context.log('Error searching workflow history', { error, searchTerm }, 'error');
      throw error;
    }
  }

  /**
   * Get recent workflow executions
   * @param limit - Maximum number of results (default: 10)
   * @returns Array of recent workflow history items
   */
  async getRecentWorkflowExecutions(limit: number = 10): Promise<IWorkflowHistoryItem[]> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      const scope = await this.runAccess().listScope();
      if (!scope) return [];
      
      return await lifecycleManager.getRecentWorkflowExecutions(limit, scope);
    } catch (error) {
      this.context.log('Error getting recent workflow executions', { error, limit }, 'error');
      throw error;
    }
  }

  // ============================================
  // Workflow History Management
  // ============================================

  /**
   * Retention sweep — now an ALIAS for {@link archiveWorkflowInstances}.
   *
   * RC2: this used to call `sweepExpiredInstances`, which deletes terminal
   * instances WITHOUT exporting them. It was guarded only against a *scheduled*
   * archive workflow, and `core.ArchiveWorkflowRuns@1.0.0` is not scheduled by
   * default — so in a default deployment a WORKFLOW_ADMIN calling this mutation
   * still destroyed history that had never been archived, silently. That is the
   * exact loss B5 says must be resolved, so the mutation now takes B5's second
   * option: "make it call the archive first and delete only what the archive
   * verified".
   *
   * Consequences of the change:
   *  - `deleted`/`matched` are populated from the archive outcome, so the
   *    existing callers and message wording keep working;
   *  - anything ineligible for archival (a RUNNABLE row, a salvage-blocked row)
   *    is NOT deleted — that is the point;
   *  - a `dryRun` reports what would be archived and deleted, and writes nothing;
   *  - `LifecycleManager.sweepExpiredInstances` still exists (and is still
   *    tested) but is no longer reachable from any mutation or timer. Retiring it
   *    outright is a follow-up once nothing else references it.
   *
   * Only COMPLETE and TERMINATED instances are eligible - Runnable and Suspended
   * instances are live work and are refused even if a caller asks for them.
   *
   * RESIDUAL GAP (#169 item 1). This alias reaches the archive through
   * `lifecycleManager.archiveExpiredInstances` rather than through
   * `this.archiveWorkflowInstances`, so it does NOT inherit that method's
   * `@roles(WORKFLOW_ARCHIVE_ROLES)` guard — its only gate is the `@auth` on the
   * GraphQL mutation, and a workflow can call it through `service_invoke` too.
   * Routing it through the guarded method would change who may use the
   * Operations dashboard (the form admits WORKFLOW_OPERATOR and USER), which is
   * a product decision, so it is recorded here rather than changed silently.
   *
   * The exposure is NARROWER than "an unprivileged caller can archive anything"
   * (review S3 on #170). Because the window resolves through the shared
   * raise-only clamp, such a caller cannot pick a window narrower than
   * `REACTORY_WORKFLOW_ARCHIVE_DAYS`; only COMPLETE and TERMINATED rows are ever
   * eligible; and a row is deleted only after its archive has been written and
   * verified. What remains is extra LOAD and TIMING on a collection that is
   * already the slowest thing in the platform — not unauthorised data loss.
   */
  async sweepWorkflowInstances(input: IWorkflowRetentionInput): Promise<IWorkflowRetentionResult> {
    const startedAt = Date.now();
    const dryRun = coerceBoolean(input?.dryRun, false);
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();

      if (!lifecycleManager) {
        return {
          success: false,
          message: 'No lifecycle manager available - the workflow persistence provider is not configured.',
          matched: 0,
          deleted: 0,
          batches: 0,
          hasMore: false,
          cutoff: new Date().toISOString(),
          statuses: [],
          dryRun,
          durationMs: Date.now() - startedAt,
        };
      }

      // RC2: there is no delete-without-archive path any more. The sweep is an
      // alias for the archive, so "delete" only ever follows "verified".
      const statusNames = input?.statuses;
      let statuses: number[] | undefined;

      if (Array.isArray(statusNames) && statusNames.length > 0) {
        const normalised = statusNames.map((s) => String(s).trim().toUpperCase());

        // Reject unknown names instead of silently dropping them. Filtering them
        // out meant a typo (e.g. "COMPLETED") produced an empty list, which then
        // fell back to the default [COMPLETE, TERMINATED] - so a caller who asked
        // for something narrow got the widest possible sweep instead of an error.
        // `hasOwnProperty` alone also accepts numeric strings ("2"), because a
        // numeric enum carries a reverse mapping: WorkflowESStatus['2'] === 'COMPLETE'.
        // Those resolve to a NAME rather than a number and would later be rejected
        // by the lifecycle manager with a confusing "only COMPLETE and TERMINATED"
        // message. Require a forward, numeric-valued mapping instead.
        const unknown = normalised.filter(
          (name) => typeof (WorkflowESStatus as any)[name] !== 'number'
        );
        if (unknown.length > 0) {
          const valid = Object.keys(WorkflowESStatus).filter((k) => Number.isNaN(Number(k)));
          return {
            success: false,
            message: `Unknown workflow status name(s): ${unknown.join(', ')}. Valid values: ${valid.join(', ')}.`,
            matched: 0,
            deleted: 0,
            batches: 0,
            hasMore: false,
            cutoff: new Date().toISOString(),
            statuses: [],
            dryRun,
            durationMs: Date.now() - startedAt,
          };
        }

        statuses = normalised.map((name) => (WorkflowESStatus as any)[name] as number);
      }

      const archive = await lifecycleManager.archiveExpiredInstances({
        olderThanDays: input?.olderThanDays,
        statuses: statuses as any,
        batchSize: input.batchSize,
        maxBatches: input.maxBatches,
        dryRun,
      });

      // `matched` is the retention predicate's count, and it comes from the
      // archive's STRUCTURED `eligible` field — never from `archived`/`deleted`,
      // which are 0 by definition on a dry run. Deriving it from those counts
      // made a 67,246-row backlog report `matched: 0` alongside the archive's own
      // "67246 ... would be archived": the exact PR #144 bug class this ticket
      // names, in the one mutation an operator uses to SIZE the delete.
      //
      // `IWorkflowRetentionResult.matched` is documented as "instances matched by
      // the retention predicate", so this is also the published GraphQL contract.
      const matched = typeof archive.eligible === 'number'
        ? archive.eligible
        : archive.archived + archive.deleted;

      // Word the message for the MODE, and never re-word the archive's own.
      // A failed run (a held lock, a verification failure, no REACTORY_DATA) must
      // read as what happened, not as "nothing found" — that inversion is how a
      // stopped archive becomes invisible.
      const message = !archive.success
        ? archive.message
        : dryRun
          ? archive.message
          : archive.deleted > 0 || archive.archived > 0
            ? `Archived and deleted ${archive.deleted} terminal instance(s) older than ${archive.cutoff} ` +
              `(${archive.archived} archived, ${archive.logsMoved} log file(s))`
            : `No terminal instances older than ${archive.cutoff} were found`;

      return {
        success: archive.success,
        message,
        matched,
        deleted: archive.deleted,
        batches: archive.batches,
        hasMore: archive.hasMore,
        cutoff: archive.cutoff,
        statuses: (statuses && statuses.length > 0 ? statuses : [WorkflowESStatus.COMPLETE, WorkflowESStatus.TERMINATED])
          .map((s: number) => WorkflowESStatus[s]),
        dryRun,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      this.context.log('Error sweeping workflow instances', { error, input }, 'error');
      return {
        success: false,
        message: `Retention sweep failed: ${error?.message || String(error)}`,
        matched: 0,
        deleted: 0,
        batches: 0,
        hasMore: false,
        cutoff: new Date().toISOString(),
        statuses: [],
        dryRun,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  /**
   * Archive terminal workflow instances older than a cutoff, then delete only
   * what was written and verified on disk.
   *
   * This is the entry point behind the `core.ArchiveWorkflowRuns@1.0.0` YAML
   * workflow (`service_invoke`). It SUPERSEDES the delete-only retention sweep
   * on the automatic path: `startRetentionSweeper` now calls this instead of
   * `sweepExpiredInstances`, because a run that is deleted but never exported
   * cannot be recovered, while an exported-but-not-deleted run can simply be
   * deleted on the next pass.
   *
   * CONTRACT (same shape as `sweepWorkflowInstances`, one mental model):
   *  - `dryRun` reports the EXACT eligible count and writes/deletes nothing;
   *  - work is bounded by `batchSize` x `maxBatches` and `hasMore` reports the
   *    remainder;
   *  - an empty eligible set is a clean no-op with a truthful message;
   *  - a batch whose written gzip fails verification leaves MongoDB untouched.
   *
   * AUTHORISATION (#169 item 1). This method deletes rows once they are archived,
   * so it carries the same guard as the purge: {@link WORKFLOW_ARCHIVE_ROLES}.
   * The guard is on the METHOD, not only on the GraphQL mutation, because a
   * workflow reaches it through `service_invoke` without passing a resolver.
   * The scheduled `core.ArchiveWorkflowRuns@1.0.0` path runs under the system
   * context (`SYSTEM`), which the list includes; a runAs schedule must name an
   * ADMIN / WORKFLOW_ADMIN / SYSADMIN user.
   */
  @roles(WORKFLOW_ARCHIVE_ROLES)
  async archiveWorkflowInstances(input: IWorkflowArchiveInput): Promise<IWorkflowArchiveResult> {
    const startedAt = Date.now();
    // YAML `service_invoke` interpolates inputs to strings; parse leniently so a
    // scheduled dry run cannot be reported as a real one (or vice versa).
    const dryRun = coerceBoolean(input?.dryRun, false);

    const failure = (message: string): IWorkflowArchiveResult => ({
      success: false,
      message,
      archived: 0,
      deleted: 0,
      logsMoved: 0,
      logsMissing: 0,
      skippedSalvage: 0,
      alreadyArchived: 0,
      eligible: 0,
      batches: 0,
      hasMore: false,
      stopReason: 'noEligible',
      rearchived: 0,
      cutoff: new Date().toISOString(),
      archiveRoot: '',
      bytesWritten: 0,
      durationMs: Date.now() - startedAt,
      dryRun,
      buckets: [],
    });

    try {
      const workflowRunner = await this.getWorkflowRunner();
      const lifecycleManager = workflowRunner?.getLifecycleManager();

      if (!lifecycleManager) {
        throw new WorkflowArchiveFailureError(
          failure(
            'No lifecycle manager available - the workflow persistence provider is not configured.',
          ),
        );
      }

      const result = await lifecycleManager.archiveExpiredInstances(input);

      // RC3: the scheduled workflow must not go green on a failed archive.
      // `ServiceInvokeStep` only reports failure when the method THROWS, and the
      // workflow's `checkSuccess` condition merely logs — so returning a
      // `success:false` result made a verification failure, a missing
      // REACTORY_DATA or a locked root look like a completed run forever. Nothing
      // else in this codebase consumes this method as a value (there is no
      // GraphQL mutation for it), so throwing is safe here and correct there.
      if (!result.success) {
        throw new WorkflowArchiveFailureError(result);
      }

      return result;
    } catch (error) {
      if (error instanceof WorkflowArchiveFailureError) throw error;
      this.context.log('Error archiving workflow instances', { error, input }, 'error');
      throw new WorkflowArchiveFailureError(
        failure(`Workflow archive failed: ${error?.message || String(error)}`),
      );
    }
  }

  /**
   * Delete a single workflow execution history item
   * @param instanceId - The workflow instance ID to delete
   * @returns Operation result
   */
  async deleteWorkflowHistory(instanceId: string): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      // Needs the same right as cancelling the run, within its client (runHistoryDeletion.ts).
      return await deleteRunHistory(this.context, this.runAccess(), workflowRunner?.getLifecycleManager(), instanceId);
    } catch (error) {
      this.context.log('Error deleting workflow history', { error, instanceId }, 'error');
      return {
        success: false,
        message: `Failed to delete workflow history: ${error.message}`
      };
    }
  }


  /**
   * Delete multiple workflow execution history items
   * @param instanceIds - Array of workflow instance IDs to delete
   * @returns Operation result
   */
  async deleteWorkflowHistoryBatch(instanceIds: string[]): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      // Every id is checked like a single deletion (runHistoryDeletion.ts).
      return await deleteRunHistoryBatch(this.context, this.runAccess(), workflowRunner?.getLifecycleManager(), instanceIds);
    } catch (error) {
      this.context.log('Error deleting workflow history batch', { error, instanceIds }, 'error');
      return {
        success: false,
        message: `Failed to delete workflow history batch: ${error.message}`
      };
    }
  }


  /**
   * Clear all workflow execution history for a specific workflow definition
   * @param workflowDefinitionId - The workflow definition ID
   * @returns Operation result
   */
  async clearWorkflowHistory(workflowDefinitionId: string): Promise<IWorkflowOperationResult> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      // Only runs in the caller's list scope, in the query (runHistoryDeletion.ts).
      return await clearRunHistory(this.context, this.runAccess(), workflowRunner?.getLifecycleManager(), workflowDefinitionId);
    } catch (error) {
      this.context.log('Error clearing workflow history', { error, workflowDefinitionId }, 'error');
      return {
        success: false,
        message: `Failed to clear workflow history: ${error.message}`
      };
    }
  }

  // Workflow Schedules
  async getWorkflowSchedules(pagination?: IPaginationInput): Promise<IPaginatedSchedules> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const scheduler = workflowRunner?.getScheduler();
      const rawEntries = await this.visibleSchedules<[string, any]>(
        workflowRunner,
        Array.from(await scheduler?.getSchedules() || []) as [string, any][],
        (entry) => entry?.[1],
        ([key, value]) => [key, withoutAdminOnlySettings(value)],
      );
      const callerId = (await this.getWorkflowAccess().getPrincipal()).userId;
      const schedules = rawEntries.map((entry: any) => {
        const key = entry[0];
        const val = entry[1];
        if (!val) return null;
        const config = val.config || val;
        return {
          id: config.id || key,
          name: config.name || key,
          description: config.description || null,
          workflow: config.workflow,
          schedule: config.schedule,
          properties: config.properties || null,
          propertiesFormId: config.propertiesFormId || null,
          retry: config.retry || null,
          timeout: config.timeout || null,
          maxConcurrent: config.maxConcurrent || null,
          monitoring: config.monitoring || null,
          lastRun: val.lastExecutionTime || val.lastRun || null,
          nextRun: val.nextExecutionTime || val.nextRun || null,
          runCount: val.runCount || 0,
          errorCount: val.errorCount || 0,
          isRunning: val.isRunning || false,
          enabled: val.enabled !== undefined ? val.enabled : (config.enabled !== undefined ? config.enabled : (config.schedule?.enabled ?? true)),
          ...ownershipFields(val, callerId),
        };
      }).filter(Boolean);
      
      // Apply pagination
      const page = pagination?.page || 1;
      const limit = pagination?.limit || 10;
      const startIndex = (page - 1) * limit;
      const endIndex = startIndex + limit;
      
      const paginatedSchedules = schedules.slice(startIndex, endIndex);
      const total = schedules.length;
      const pages = Math.ceil(total / limit);

      return {
        schedules: paginatedSchedules,
        pagination: {
          page,
          pages,
          limit,
          total
        }
      };
    } catch (error) {
      this.context.log('Error getting workflow schedules', { error }, 'error');
      throw error;
    }
  }

  async getWorkflowSchedule(scheduleId: string): Promise<IScheduledWorkflow> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const scheduler = workflowRunner?.getScheduler();
      const found = await scheduler?.getSchedule(scheduleId);
      // A schedule of a workflow the caller may not view is reported exactly
      // like an unknown one.
      const [schedule] = found ? await this.visibleSchedules(workflowRunner, [found]) : [];

      if (!schedule) {
        throw new Error(`Workflow schedule ${scheduleId} not found`);
      }

      return schedule;
    } catch (error) {
      this.context.log('Error getting workflow schedule', { error }, 'error');
      throw error;
    }
  }

  /**
   * Flatten an IScheduledWorkflow into the shape expected by the WorkflowSchedule GraphQL type
   */
  private flattenScheduledWorkflow(scheduled: IScheduledWorkflow): any {
    return {
      ...scheduled.config,
      lastRun: scheduled.lastRun,
      nextRun: scheduled.nextRun,
      runCount: scheduled.runCount,
      errorCount: scheduled.errorCount,
      isRunning: scheduled.isRunning,
      // `config` optional-chained like its nested `schedule`, so a scheduler
      // entry without one does not throw.
      enabled: scheduled.config?.schedule?.enabled !== false,
    };
  }

  // ── Changing schedules ───────────────────────────────────────────────────
  //
  // Two kinds (see `ownedSchedules.ts`): platform schedules are files, for
  // workflow administrators only, as before; personal schedules are database
  // schedules owned by their creator. Every create, change, start, stop and
  // delete is authorised here, in front of the scheduler and the schedule
  // store, so GraphQL, the REST routes and any other caller get the same rules.
  // A personal schedule the caller may not manage is answered for exactly as
  // an unknown one.

  /** The database schedule store; replaceable through `props.scheduleStore`. */
  private scheduleStore(): MongoScheduleStore {
    if (!this.ownedScheduleStore) {
      this.ownedScheduleStore = (this.props?.scheduleStore as MongoScheduleStore) || new MongoScheduleStore();
    }
    return this.ownedScheduleStore;
  }

  private scheduleClock(): Date {
    return typeof this.props?.now === 'function' ? this.props.now() : new Date();
  }

  private async requireScheduler(): Promise<{ runner: WorkflowRunner; scheduler: any }> {
    const runner = await this.getWorkflowRunner();
    const scheduler = runner?.getScheduler();
    if (!scheduler) throw new Error('Workflow scheduler is not available');
    return { runner, scheduler };
  }

  private scheduleNotFound(scheduleId: string): Error {
    return new Error(`Workflow schedule ${scheduleId} not found`);
  }

  /** A store error as the caller should see it: invalid input is a bad request. */
  private scheduleStoreFailure(error: unknown, scheduleId?: string): unknown {
    if (error instanceof ScheduleStoreError) {
      if (error.code === 'INVALID_SCHEDULE') return new BadRequestError(error.message, { errors: error.errors });
      if (error.code === 'NOT_FOUND' || error.code === 'INVALID_ID') return this.scheduleNotFound(scheduleId ?? '');
    }
    return error as Error;
  }

  /**
   * The schedule with this id: the scheduler's entry, or, for a database
   * schedule this server does not hold yet (written on another server since
   * its last sync), the stored one. Throws "not found" when there is none.
   */
  private async resolveScheduleEntry(scheduler: any, scheduleId: string): Promise<any> {
    const held = await scheduler?.getSchedule?.(scheduleId);
    if (held) return held;
    if (isDatabaseScheduleId(scheduleId)) {
      const stored = await this.scheduleStore().get(scheduleId).catch((): null => null);
      if (stored && !stored.deletedAt) return storedAsEntry(stored);
    }
    throw this.scheduleNotFound(scheduleId);
  }

  /**
   * Throws unless the caller may change the schedule: for a personal schedule,
   * its owner or a workflow administrator of its client ("not found" for anyone
   * else); for a platform schedule, a workflow administrator ("insufficient
   * permissions" for a caller who sees it, "not found" for one who does not).
   */
  private async authorizeScheduleChange(runner: WorkflowRunner, entry: any, scheduleId: string): Promise<void> {
    const access = this.getWorkflowAccess();
    const resource = scheduleAccessResource(entry);
    const refused = async () => auditAccessRefusal(this.context, {
      operation: 'change_schedule', permission: 'manage', resource, decision: await access.explain('manage', resource),
    }).catch((): void => undefined);
    if (isOwnedSchedule(entry)) {
      if (await access.can('manage', resource)) return;
      await refused();
      throw this.scheduleNotFound(scheduleId);
    }
    if (isWorkflowAdminPrincipal(await access.getPrincipal())) return;
    await refused();
    const [visible] = await this.visibleSchedules(runner, [entry]);
    if (!visible) throw this.scheduleNotFound(scheduleId);
    throw new InsufficientPermissions('Only workflow administrators change platform schedules', { scheduleId });
  }

  /**
   * A schedule as the API returns it: flattened, with what it says about
   * ownership and about the version of the workflow it runs.
   */
  private async presentSchedule(entry: any): Promise<any> {
    const principal = await this.getWorkflowAccess().getPrincipal();
    let registered: any[] = [];
    try {
      registered = ((await this.getWorkflowRunner())?.getRegisteredWorkflows() || []) as any[];
    } catch {
      registered = [];
    }
    return {
      ...this.flattenScheduledWorkflow(entry),
      ...ownershipFields(entry, principal.userId),
      ...scheduleVersionFields(entry, registered),
    };
  }

  async createWorkflowSchedule(config: IScheduleConfigInput): Promise<any> {
    try {
      const principal = await this.getWorkflowAccess().getPrincipal();
      const isAdmin = isWorkflowAdminPrincipal(principal);
      const kind = parseScheduleKind(config?.kind) ?? (isAdmin ? 'platform' : 'personal');
      assertNoRunAs(config, kind);
      if (kind === 'personal') return await this.createPersonalSchedule(config, principal, isAdmin);

      if (!isAdmin) {
        throw new InsufficientPermissions('Only workflow administrators create platform schedules');
      }
      const { scheduler } = await this.requireScheduler();

      // Build the full IScheduleConfig from the input
      const scheduleConfig: IScheduleConfig = {
        id: config.id || `${config.workflow.nameSpace || 'default'}.${config.workflow.id}`.toLowerCase().replace(/[^a-z0-9.]/g, '-'),
        name: config.name,
        description: config.description,
        workflow: {
          id: config.workflow.id,
          version: config.workflow.version || '1',
          nameSpace: config.workflow.nameSpace,
        },
        schedule: {
          cron: config.schedule.cron,
          timezone: config.schedule.timezone,
          enabled: config.schedule.enabled !== false,
        },
        properties: config.properties,
        propertiesFormId: config.propertiesFormId,
        retry: config.retry,
        timeout: config.timeout,
        maxConcurrent: config.maxConcurrent,
      };

      const newSchedule = await scheduler.createSchedule(scheduleConfig);
      await auditScheduleChange(this.context, 'create', { scheduleId: scheduleConfig.id, kind: 'platform' });
      return await this.presentSchedule(newSchedule);
    } catch (error) {
      this.context.log('Error creating workflow schedule', { error, name: config?.name, workflow: config?.workflow }, 'error');
      throw error;
    }
  }

  /** A personal schedule: owned by the caller, in the caller's current client. */
  private async createPersonalSchedule(config: IScheduleConfigInput, principal: any, isAdmin: boolean): Promise<any> {
    if (!principal.userId) throw new InsufficientPermissions('Sign in to create a schedule');
    const partner: any = (this.context as any)?.partner;
    if (!principal.clientId || !principal.clientKey) throw new BadRequestError('A schedule needs a current client');
    const { runner, scheduler } = await this.requireScheduler();

    const target = personalScheduleTarget(config.workflow);
    const workflow = await this.scheduleTargetFor(runner, target, principal);
    // On someone else's user-owned workflow, the schedule keeps the version it
    // was made on (the newest, when none is named) until its owner moves it.
    const version = pinnedScheduleVersion(target.version, workflow, principal.userId);
    if (version) target.version = version;
    const timing = config.schedule || ({} as IScheduleConfigInput['schedule']);
    this.assertCron(timing.cron);

    const secretRefs = scheduleSecretNames(config.properties);
    await assertOwnerHasSecrets(principal.userId, principal.clientId, secretRefs, scheduleRequiredSecrets(workflow, principal.userId));

    let maxConcurrent: number | null = config.maxConcurrent ?? null;
    if (!isAdmin) {
      const limits = readClientScheduleLimits(partner);
      const store = this.scheduleStore();
      const live = (await store.listByOwner(principal.userId)).filter((stored) => stored.clientId === principal.clientId);
      if (live.length >= limits.maxSchedulesPerUser) {
        throw new BadRequestError(`You have ${live.length} schedule(s) in this client; the limit is ${limits.maxSchedulesPerUser}`);
      }
      maxConcurrent = this.limitedConcurrency(maxConcurrent, limits);
      this.assertInterval(timing.cron, timing.timezone, limits);
    }

    let stored: IStoredSchedule;
    try {
      stored = await this.scheduleStore().create({
        name: config.name,
        description: config.description ?? null,
        workflow: { nameSpace: target.nameSpace, name: target.name, version: target.version ?? null },
        schedule: { cron: timing.cron, timezone: timing.timezone ?? null, enabled: timing.enabled !== false },
        properties: config.properties ?? {},
        propertiesFormId: config.propertiesFormId ?? null,
        ownerId: principal.userId,
        clientId: principal.clientId,
        clientKey: principal.clientKey,
        retry: config.retry ?? null,
        timeout: config.timeout ?? null,
        maxConcurrent,
        secretRefs,
      }, principal.userId);
    } catch (error) {
      throw this.scheduleStoreFailure(error);
    }
    const held = await scheduler.refreshDatabaseSchedule(stored.config.id);
    await auditScheduleChange(this.context, 'create', {
      scheduleId: stored.config.id, ownerId: principal.userId, clientId: principal.clientId, kind: 'personal',
    });
    return this.presentSchedule(held ?? storedAsEntry(stored));
  }

  /**
   * The registered workflow a personal schedule would run (its pinned version,
   * else the newest), which `principal` must hold `schedule` on. A workflow the
   * principal may not even view is reported as not registered.
   */
  private async scheduleTargetFor(
    runner: WorkflowRunner,
    target: { nameSpace: string; name: string; version?: string },
    principal: any,
  ): Promise<any> {
    const label = `${target.nameSpace}.${target.name}`;
    const workflow: any = runner?.getWorkflowByName(target.nameSpace, target.name, target.version);
    const access = this.getWorkflowAccess();
    if (!workflow || isHiddenWorkflow(workflow) || !(await access.can('view', workflowAccessResource(workflow), principal))) {
      if (workflow) await this.auditRefusal('schedule', 'schedule', workflow);
      throw workflowNotRegisteredError(label, target.version || 'latest');
    }
    if (!(await access.can('schedule', workflowAccessResource(workflow), principal))) {
      await this.auditRefusal('schedule', 'schedule', workflow);
      throw new InsufficientPermissions(`Scheduling workflow ${registeredWorkflowId(workflow)} is not permitted`, {
        workflowId: registeredWorkflowId(workflow),
      });
    }
    return workflow;
  }

  private assertCron(expression: unknown): void {
    if (typeof expression !== 'string' || !expression.trim() || !cron.validate(expression)) {
      throw new BadRequestError(`Invalid cron expression: ${String(expression ?? '')}`);
    }
  }

  private assertInterval(expression: string, timezone: string | null | undefined, limits: IScheduleLimits): void {
    let violation: string | null;
    try {
      violation = cronIntervalViolation(expression, timezone, limits.minIntervalMinutes, this.scheduleClock());
    } catch (error) {
      throw new BadRequestError((error as Error).message);
    }
    if (violation) throw new BadRequestError(violation);
  }

  private limitedConcurrency(requested: number | null | undefined, limits: IScheduleLimits): number {
    if (requested !== null && requested !== undefined && requested > limits.maxConcurrent) {
      throw new BadRequestError(`At most ${limits.maxConcurrent} run(s) of a schedule may be in progress at once in this client`);
    }
    return requested ?? limits.maxConcurrent;
  }

  async updateWorkflowSchedule(scheduleId: string, updates: IUpdateScheduleInput): Promise<any> {
    try {
      const { runner, scheduler } = await this.requireScheduler();
      const entry = await this.resolveScheduleEntry(scheduler, scheduleId);
      await this.authorizeScheduleChange(runner, entry, scheduleId);
      const kind = kindOfSchedule(entry);
      assertNoRunAs(updates, kind);
      if (kind === 'personal') return await this.changePersonalSchedule(runner, scheduler, entry, this.personalChanges(updates));

      // Build partial IScheduleConfig from the update input
      const configUpdates: Partial<IScheduleConfig> = {};
      if (updates.name !== undefined) configUpdates.name = updates.name;
      if (updates.description !== undefined) configUpdates.description = updates.description;
      if (updates.workflow) configUpdates.workflow = { id: updates.workflow.id, version: updates.workflow.version || '1', nameSpace: updates.workflow.nameSpace };
      if (updates.schedule) configUpdates.schedule = { cron: updates.schedule.cron, timezone: updates.schedule.timezone, enabled: updates.schedule.enabled };
      if (updates.properties !== undefined) configUpdates.properties = updates.properties;
      if (updates.propertiesFormId !== undefined) configUpdates.propertiesFormId = updates.propertiesFormId;
      if (updates.retry !== undefined) configUpdates.retry = updates.retry;
      if (updates.timeout !== undefined) configUpdates.timeout = updates.timeout;
      if (updates.maxConcurrent !== undefined) configUpdates.maxConcurrent = updates.maxConcurrent;

      const schedule = await scheduler.updateScheduleConfig(scheduleId, configUpdates);
      await auditScheduleChange(this.context, 'update', { scheduleId, kind: 'platform', changed: Object.keys(configUpdates).sort() });
      return await this.presentSchedule(schedule);
    } catch (error) {
      this.context.log('Error updating workflow schedule', { error, scheduleId }, 'error');
      throw error;
    }
  }

  /** The changes an update input asks of a personal schedule; fields left out are not changed. */
  private personalChanges(updates: IUpdateScheduleInput): WorkflowScheduleChanges {
    const changes: WorkflowScheduleChanges = {};
    const input: any = updates || {};
    for (const key of ['name', 'description', 'properties', 'propertiesFormId', 'retry', 'timeout', 'maxConcurrent'] as const) {
      if (input[key] !== undefined) (changes as any)[key] = input[key];
    }
    if (input.workflow) {
      const target = personalScheduleTarget(input.workflow);
      changes.workflow = { nameSpace: target.nameSpace, name: target.name, version: target.version ?? null };
    }
    if (input.schedule) {
      const schedule: WorkflowScheduleChanges['schedule'] = {};
      if (input.schedule.cron !== undefined) schedule.cron = input.schedule.cron;
      if (input.schedule.timezone !== undefined) schedule.timezone = input.schedule.timezone;
      if (input.schedule.enabled !== undefined && input.schedule.enabled !== null) schedule.enabled = input.schedule.enabled;
      changes.schedule = schedule;
    }
    return changes;
  }

  /**
   * Apply changes to a personal schedule. Unless the change only disables it,
   * the owner must still hold `schedule` on the workflow it will run, have every
   * secret it refers to and every secret the workflow requires, and keep within
   * the client's limits (unless the owner administers workflows there). The
   * checks are the owner's, whoever makes the change.
   */
  private async changePersonalSchedule(
    runner: WorkflowRunner,
    scheduler: any,
    entry: any,
    changes: WorkflowScheduleChanges,
  ): Promise<any> {
    const access = this.getWorkflowAccess();
    const caller = await access.getPrincipal();
    const config = scheduleConfigOf(entry);
    const scheduleId: string = config.id;
    const ownerId = String(entry.ownerId);
    const clientId = String(entry.clientId);
    const changed = Object.keys(changes).sort();
    const onlyDisables = changed.length === 1 && changed[0] === 'schedule'
      && Object.keys(changes.schedule || {}).length === 1 && changes.schedule?.enabled === false;

    if (!onlyDisables) {
      let owner: { principal: any; isWorkflowAdmin: boolean; client: any };
      if (caller.userId === ownerId) {
        owner = { principal: caller, isWorkflowAdmin: isWorkflowAdminPrincipal(caller), client: (this.context as any)?.partner };
      } else {
        try {
          owner = await loadScheduleOwner({ ownerId, clientId, clientKey: entry.clientKey ?? null });
        } catch (error) {
          throw new BadRequestError(`The schedule can only be disabled or deleted: ${(error as Error).message}`);
        }
      }

      const target = changes.workflow
        ? { nameSpace: changes.workflow.nameSpace as string, name: changes.workflow.name as string, ...(changes.workflow.version ? { version: changes.workflow.version } : {}) }
        : { nameSpace: config.workflow.nameSpace, name: config.workflow.name, ...(config.workflow.version ? { version: config.workflow.version } : {}) };
      const workflow = await this.scheduleTargetFor(runner, target, owner.principal);

      // A schedule on someone else's user-owned workflow stays pinned: a change
      // that names the workflow without a version pins the version found for
      // it, and only the schedule's owner moves it to another version.
      if (changes.workflow) {
        const version = pinnedScheduleVersion(changes.workflow.version, workflow, ownerId);
        if (version) changes.workflow.version = version;
      }
      assertMayMoveScheduleVersion({
        workflow,
        scheduleOwnerId: ownerId,
        callerId: caller.userId,
        current: config.workflow?.version || null,
        next: changes.workflow ? (changes.workflow.version || null) : (config.workflow?.version || null),
        scheduleId,
      });

      const properties = changes.properties !== undefined ? changes.properties : config.properties;
      const secretRefs = scheduleSecretNames(properties);
      await assertOwnerHasSecrets(ownerId, clientId, secretRefs, scheduleRequiredSecrets(workflow, ownerId));
      changes.secretRefs = secretRefs;

      const cronExpression = changes.schedule?.cron ?? config.schedule.cron;
      const timezone = changes.schedule?.timezone !== undefined ? changes.schedule.timezone : config.schedule.timezone;
      this.assertCron(cronExpression);
      if (!owner.isWorkflowAdmin) {
        const limits = readClientScheduleLimits(owner.client);
        this.assertInterval(cronExpression, timezone, limits);
        const requested = changes.maxConcurrent !== undefined ? changes.maxConcurrent : config.maxConcurrent;
        const limited = this.limitedConcurrency(requested ?? null, limits);
        if (changes.maxConcurrent !== undefined || config.maxConcurrent === undefined) changes.maxConcurrent = limited;
      }
    }

    let stored: IStoredSchedule;
    try {
      stored = await this.scheduleStore().update(scheduleId, changes, caller.userId);
    } catch (error) {
      throw this.scheduleStoreFailure(error, scheduleId);
    }
    const held = await scheduler.refreshDatabaseSchedule(scheduleId);
    await auditScheduleChange(this.context, 'update', { scheduleId, ownerId, clientId, kind: 'personal', changed });
    return this.presentSchedule(held ?? storedAsEntry(stored));
  }

  async deleteWorkflowSchedule(scheduleId: string): Promise<IWorkflowOperationResult> {
    try {
      const { runner, scheduler } = await this.requireScheduler();
      const entry = await this.resolveScheduleEntry(scheduler, scheduleId);
      await this.authorizeScheduleChange(runner, entry, scheduleId);

      if (entry.source === 'database') {
        const caller = await this.getWorkflowAccess().getPrincipal();
        try {
          await this.scheduleStore().remove(scheduleId, caller.userId);
        } catch (error) {
          throw this.scheduleStoreFailure(error, scheduleId);
        }
        await scheduler.refreshDatabaseSchedule(scheduleId);
      } else {
        await scheduler.removeSchedule(scheduleId);
      }
      await auditScheduleChange(this.context, 'delete', {
        scheduleId, ownerId: entry.ownerId ?? null, clientId: entry.clientId ?? null, kind: kindOfSchedule(entry),
      });

      return {
        success: true,
        message: `Workflow schedule ${scheduleId} deleted successfully`
      };
    } catch (error) {
      this.context.log('Error deleting workflow schedule', { error, scheduleId }, 'error');
      return {
        success: false,
        message: `Failed to delete workflow schedule: ${error.message}`
      };
    }
  }

  /**
   * Start or stop a schedule. A file schedule's cron task is started or
   * stopped on this server, as before. A database schedule is enabled or
   * disabled in the store, so the change holds on every server and across
   * restarts; enabling a personal schedule repeats the checks of a change.
   */
  private async setScheduleRunning(scheduleId: string, running: boolean): Promise<void> {
    const { runner, scheduler } = await this.requireScheduler();
    const entry = await this.resolveScheduleEntry(scheduler, scheduleId);
    await this.authorizeScheduleChange(runner, entry, scheduleId);
    if (entry.source !== 'database') {
      if (running) await scheduler.startSchedule(scheduleId);
      else await scheduler.stopSchedule(scheduleId);
      return;
    }
    if (isOwnedSchedule(entry)) {
      await this.changePersonalSchedule(runner, scheduler, entry, { schedule: { enabled: running } });
      return;
    }
    const caller = await this.getWorkflowAccess().getPrincipal();
    try {
      await this.scheduleStore().setEnabled(scheduleId, running, caller.userId);
    } catch (error) {
      throw this.scheduleStoreFailure(error, scheduleId);
    }
    await scheduler.refreshDatabaseSchedule(scheduleId);
    await auditScheduleChange(this.context, 'update', { scheduleId, clientId: entry.clientId ?? null, kind: 'platform', changed: ['schedule'] });
  }

  async startSchedule(scheduleId: string): Promise<IWorkflowOperationResult> {
    try {
      await this.setScheduleRunning(scheduleId, true);
      
      return {
        success: true,
        message: `Workflow schedule ${scheduleId} started successfully`
      };
    } catch (error) {
      this.context.log('Error starting workflow schedule', { error, scheduleId }, 'error');
      return {
        success: false,
        message: `Failed to start workflow schedule: ${error.message}`
      };
    }
  }

  async stopSchedule(scheduleId: string): Promise<IWorkflowOperationResult> {
    try {
      await this.setScheduleRunning(scheduleId, false);
      
      return {
        success: true,
        message: `Workflow schedule ${scheduleId} stopped successfully`
      };
    } catch (error) {
      this.context.log('Error stopping workflow schedule', { error, scheduleId }, 'error');
      return {
        success: false,
        message: `Failed to stop workflow schedule: ${error.message}`
      };
    }
  }

  async reloadSchedules(): Promise<IWorkflowOperationResult> {
    try {
      if (!isWorkflowAdminPrincipal(await this.getWorkflowAccess().getPrincipal())) {
        throw new InsufficientPermissions('Only workflow administrators reload schedules');
      }
      const workflowRunner = await this.getWorkflowRunner();
      const scheduler = workflowRunner?.getScheduler();
      await scheduler?.reloadSchedules();
      
      return {
        success: true,
        message: 'Workflow schedules reloaded successfully'
      };
    } catch (error) {
      this.context.log('Error reloading workflow schedules', { error }, 'error');
      return {
        success: false,
        message: `Failed to reload workflow schedules: ${error.message}`
      };
    }
  }

  /**
   * The caller's own schedules in their current client, newest change first,
   * from the schedule store (so a schedule written on another server is listed
   * before this server's next sync), with this server's run state where it
   * holds the schedule. Falls back to the schedules this server holds when the
   * store cannot be read.
   */
  async getMyWorkflowSchedules(pagination?: IPaginationInput): Promise<IPaginatedSchedules> {
    const page = pagination?.page || 1;
    const limit = pagination?.limit || 10;
    const principal = await this.getWorkflowAccess().getPrincipal();
    let entries: any[] = [];
    if (principal.userId && principal.clientId) {
      const runner = await this.getWorkflowRunner();
      const scheduler: any = runner?.getScheduler();
      try {
        const stored = await this.scheduleStore().listByOwner(principal.userId);
        entries = stored
          .filter((schedule) => schedule.clientId === principal.clientId)
          .map((schedule) => storedAsEntry(schedule, scheduler?.getSchedule?.(schedule.config.id)));
      } catch (error) {
        this.context.log('Schedule store unavailable; listing the schedules this server holds', { error }, 'warn');
        entries = Array.from((scheduler?.getSchedules?.() || new Map()).values())
          .filter((held: any) => held?.ownerId === principal.userId && held?.clientId === principal.clientId);
      }
      // A schedule on a user-owned workflow is out of reach while the client
      // has user-owned workflows off (WP-62); the access service decides.
      entries = await this.getWorkflowAccess().filter('view', entries, (entry) => scheduleAccessResource(entry), principal);
    }
    const schedules = await Promise.all(entries.map((entry) => this.presentSchedule(entry)));
    const startIndex = (page - 1) * limit;
    return {
      schedules: schedules.slice(startIndex, startIndex + limit),
      pagination: { page, pages: Math.ceil(schedules.length / limit), limit, total: schedules.length },
    };
  }

  /** One of the caller's own schedules in their current client, or null. */
  async getMyWorkflowSchedule(scheduleId: string): Promise<any | null> {
    const principal = await this.getWorkflowAccess().getPrincipal();
    if (!principal.userId || !principal.clientId || !isDatabaseScheduleId(scheduleId)) return null;
    const runner = await this.getWorkflowRunner();
    const scheduler: any = runner?.getScheduler();
    let entry: any = scheduler?.getSchedule?.(scheduleId);
    if (!entry) {
      const stored = await this.scheduleStore().get(scheduleId).catch((): null => null);
      entry = stored && !stored.deletedAt ? storedAsEntry(stored) : null;
    }
    if (!entry || entry.ownerId !== principal.userId || entry.clientId !== principal.clientId) return null;
    if (!(await this.getWorkflowAccess().can('view', scheduleAccessResource(entry), principal))) return null;
    return this.presentSchedule(entry);
  }

  // ── User-owned workflow definitions (WP-32) ─────────────────────────────
  //
  // Thin methods over `userDefinitions.ts`, which decides who may do what.

  /** Create a workflow and its draft, owned by the caller in their current client. */
  async createUserWorkflow(input: ICreateUserWorkflowInput): Promise<IUserWorkflowView> {
    return this.userWorkflows().create(input);
  }

  /** Save a draft; it is stored whatever the checks find, and the problems are returned. */
  async saveUserWorkflowDraft(nameSpace: string, name: string, input: ISaveUserWorkflowDraftInput): Promise<IUserWorkflowView> {
    return this.userWorkflows().saveDraft(nameSpace, name, input);
  }

  /** Publish a draft as a new version. Refused, writing nothing, while it has problems. */
  async publishUserWorkflow(nameSpace: string, name: string, version?: string | null): Promise<IPublishUserWorkflowResult> {
    return this.userWorkflows().publish(nameSpace, name, { version });
  }

  /** Disable one version of a user-owned workflow, or every version. */
  async disableUserWorkflow(nameSpace: string, name: string, version?: string | null): Promise<IUserWorkflowView> {
    return this.userWorkflows().disable(nameSpace, name, version);
  }

  /** Enable one version of a user-owned workflow, or every version. */
  async enableUserWorkflow(nameSpace: string, name: string, version?: string | null): Promise<IUserWorkflowView> {
    return this.userWorkflows().enable(nameSpace, name, version);
  }

  /** Delete a user-owned workflow: its draft and every version. */
  async deleteUserWorkflow(nameSpace: string, name: string): Promise<IWorkflowOperationResult> {
    return this.userWorkflows().remove(nameSpace, name);
  }

  /** Set who a user-owned workflow is shared with. Takes effect without a new version. */
  async setUserWorkflowAccess(nameSpace: string, name: string, access: IWorkflowSharingInput): Promise<IUserWorkflowView> {
    return this.userWorkflows().setAccess(nameSpace, name, access);
  }

  /** Promote reviewed content of a user-owned workflow to the trusted tier (WP-34; userPromotion.ts). */
  async promoteUserWorkflow(nameSpace: string, name: string, contentHash: string, note?: string | null): Promise<any> {
    return this.userWorkflows().promote(nameSpace, name, { contentHash, note });
  }

  /** Withdraw the promotion of one version, which disables it for good (WP-34). */
  async withdrawUserWorkflowPromotion(nameSpace: string, name: string, version: string, reason: string): Promise<IUserWorkflowView> {
    return this.userWorkflows().withdrawPromotion(nameSpace, name, version, reason);
  }

  /** The open step approval requests the caller may answer (WP-37; stepApprovals.ts). */
  async getStepApprovals(): Promise<IStepApprovalView[]> {
    return listStepApprovals(this.context, await this.getWorkflowAccess().getPrincipal());
  }

  /** One step approval request the caller may answer, or null. */
  async getStepApproval(id: string): Promise<IStepApprovalView | null> {
    return getStepApproval(this.context, await this.getWorkflowAccess().getPrincipal(), id);
  }

  /** Answer a step approval request: APPROVE_ONCE, APPROVE_FOR_RUN or REJECT (with a reason). */
  async answerStepApproval(id: string, decision: string, reason?: string | null): Promise<{ request: IStepApprovalView }> {
    return answerStepApproval(this.context, await this.getWorkflowAccess().getPrincipal(), id, decision, reason);
  }

  /** One user-owned workflow in every state, for its owner or a workflow administrator of its client. */
  async getUserWorkflow(nameSpace: string, name: string): Promise<IUserWorkflowView> {
    return this.userWorkflows().get(nameSpace, name);
  }

  /** The caller's own workflows in every state (workflow administrators: another owner's, or all). */
  async getUserWorkflows(filter?: IUserWorkflowListFilter, pagination?: IPaginationInput): Promise<any> {
    return this.userWorkflows().list(filter || {}, pagination || {});
  }

  /** What the caller may do to a registered workflow (GraphQL enum values). */
  async getRegisteredWorkflowPermissions(workflow: any): Promise<string[]> {
    return this.userWorkflows().registeredPermissions(workflow);
  }

  /** A registered workflow's sharing settings, or null unless the caller may manage it. */
  async getRegisteredWorkflowAccess(workflow: any): Promise<IWorkflowAccessView | null> {
    return this.userWorkflows().registeredAccess(workflow);
  }

  /**
   * Get all schedules for a specific workflow by its complete ID
   * Workflow IDs follow the pattern: "namespace.WorkflowName@version"
   * @param workflowId - The complete workflow ID (e.g., "core.CleanCacheWorkflow@1.0.0")
   * @returns Array of schedules for the specified workflow
   */
  async getWorkflowSchedulesForWorkflowId(workflowId: string): Promise<any[]> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const scheduler = workflowRunner?.getScheduler();
      const schedules = scheduler?.getSchedulesForWorkflow(workflowId) || [];
      
      this.context.log(
        `Retrieved ${schedules.length} schedules for workflow ${workflowId}`,
        { workflowId, count: schedules.length },
        'debug'
      );

      const visible = await this.visibleSchedules(workflowRunner, schedules);
      const callerId = (await this.getWorkflowAccess().getPrincipal()).userId;
      return visible.map((schedule: IScheduledWorkflow) => {
        return {
          ...schedule.config,
          lastRun: schedule.lastRun,
          nextRun: schedule.nextRun,
          runCount: schedule.runCount,
          errorCount: schedule.errorCount,
          isRunning: schedule.isRunning,
          // `config` is optional-chained like its nested `schedule` — a
          // scheduler entry without one should not throw here.
          enabled: schedule.config?.schedule?.enabled !== false,
          ...ownershipFields(schedule, callerId),
        };
      }) || [];
    } catch (error) {
      this.context.log('Error getting schedules for workflow', { error, workflowId }, 'error');
      throw error;
    }
  }

  /**
   * Filter schedules by workflow properties (namespace, name, version)
   * This method parses workflow IDs and matches against the provided criteria
   * @param nameSpace - Optional namespace to filter by (e.g., "core")
   * @param name - Optional workflow name to filter by (e.g., "CleanCacheWorkflow")
   * @param version - Optional version to filter by (e.g., "1.0.0")
   * @param pagination - Optional pagination parameters
   * @returns Filtered schedules with pagination
   */
  async filterSchedulesByWorkflowProperties(
    nameSpace?: string,
    name?: string,
    version?: string,
    pagination?: IPaginationInput
  ): Promise<IFilteredSchedulesResponse> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const scheduler = workflowRunner?.getScheduler();
      const schedules = await this.visibleSchedules(
        workflowRunner,
        scheduler?.filterSchedulesByWorkflowProperties(nameSpace, name, version) || [],
      );
      
      // Apply pagination if provided
      const page = pagination?.page || 1;
      const limit = pagination?.limit || 10;
      const startIndex = (page - 1) * limit;
      const endIndex = startIndex + limit;
      
      const paginatedSchedules = Array.from(schedules).slice(startIndex, endIndex);
      const total = schedules.length;
      const pages = Math.ceil(total / limit);

      this.context.log(
        'Filtered schedules by workflow properties',
        { 
          nameSpace, 
          name, 
          version, 
          total,
          page,
          limit
        },
        'debug'
      );

      return {
        schedules: paginatedSchedules,
        filter: {
          nameSpace,
          name,
          version
        },
        pagination: {
          page,
          pages,
          limit,
          total
        }
      };
    } catch (error) {
      this.context.log(
        'Error filtering schedules by workflow properties',
        { error, nameSpace, name, version },
        'error'
      );
      throw error;
    }
  }

  // Audit and Monitoring
  /**
   * The workflow audit log of the caller's current client, for its workflow
   * administrators: definition, schedule, refusal and switch events, newest
   * first, paged (`workflowAuditLog.ts`).
   */
  async getWorkflowAuditLog(filter?: IAuditFilterInput, pagination?: IPaginationInput): Promise<IPaginatedAuditLogs> {
    try {
      return await readWorkflowAuditLog(this.context, await this.getWorkflowAccess().getPrincipal(), filter, pagination);
    } catch (error) {
      this.context.log('Error getting workflow audit log', { error }, 'error');
      throw error;
    }
  }

  /**
   * Whether the caller may have the log of a run, and the run's definition id
   * (needed to find the live log file). A run in the live collection is checked
   * like any read. A run that is not there (archived, or unknown) can no longer
   * be attributed to its initiator here, so only those who see every run of
   * their client get its log.
   */
  async getWorkflowInstanceLogAccess(instanceId: string): Promise<{ permitted: boolean; definitionId: string | null }> {
    const workflowRunner = await this.getWorkflowRunner();
    const run = await workflowRunner?.getLifecycleManager()?.getWorkflowHistoryById(instanceId);
    if (run) {
      return { permitted: await this.runAccess().can(RUN_READ, run), definitionId: run.workflowDefinitionId || null };
    }
    return { permitted: await this.runAccess().seesAllClientRuns(), definitionId: null };
  }

  // Legacy Support
  async getWorkflowStatus(workflowId: string): Promise<IWorkflowStatusResponse> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const registered = workflowRunner?.getWorkflowWithId(workflowId);
      // A workflow the caller may not view is reported exactly like an unknown
      // one, and only the runs the caller may see are listed.
      const viewable = !registered || (await this.isPermitted('view', registered as any));
      if (!viewable) return this.unknownWorkflowStatus(workflowRunner, workflowId);
      const workflow = registered;
            
      let status: IWorkflowStatusResponse = {
        status: 'INACTIVE',
        errors: workflow?.errors || [],
        statistics: {
          totalExecutions: 0,
          successfulExecutions: 0,
          failedExecutions: 0,
          averageExecutionTime: 0
        },
        // getWorkflowWithId returns null for an unknown id, and the line above
        // already treats `workflow` as optional — these two dereferenced it
        // bare, so asking for the status of a workflow that is not registered
        // threw "Cannot read properties of null (reading 'version')" instead of
        // reporting it as INACTIVE.
        configuration: workflowRunner?.getConfiguration(workflowId, workflow?.version),
        instances: await this.runAccess().filter(
          RUN_READ,
          (workflowRunner?.getAllWorkflowInstances() || []).filter((instance: IWorkflowInstance) => instance.workflowId === workflowId),
        ),
        dependencies: workflow?.dependencies || [],
        schedules: await this.getWorkflowSchedulesForWorkflowId(workflowId) || []
      };

      // check the configuration for the workflow
      if (status.configuration && status.configuration.enabled === false) {
        status.status = 'INACTIVE';
      }

      if(status.schedules?.length && status.schedules?.length > 0) {
        let hasEnabledSchedules = false;
        status.schedules.forEach(async (schedule: IScheduleConfig) => {
          if (schedule.schedule.enabled) {
            hasEnabledSchedules = true;
          }          
        });
        if (!hasEnabledSchedules) {
          status.status = 'INACTIVE';
        }
      }
      return status;
    } catch (error) {
      // Logged `name`, which is not in scope here — this method takes
      // `workflowId` (the identifier was copy-pasted from
      // startWorkflowLegacy). The catch block therefore threw
      // "ReferenceError: name is not defined" itself, replacing whatever the
      // real failure was with a bogus error and no diagnostic.
      this.context.log('Error getting workflow status', { error, workflowId }, 'error');
      throw error;
    }
  }

  /** What `getWorkflowStatus` answers for a workflow that is not registered. */
  private unknownWorkflowStatus(workflowRunner: WorkflowRunner, workflowId: string): IWorkflowStatusResponse {
    return {
      status: 'INACTIVE',
      errors: [],
      statistics: { totalExecutions: 0, successfulExecutions: 0, failedExecutions: 0, averageExecutionTime: 0 },
      configuration: workflowRunner?.getConfiguration(workflowId, undefined),
      instances: [],
      dependencies: [],
      schedules: [],
    } as IWorkflowStatusResponse;
  }

  async startWorkflowLegacy(name: string, data: any): Promise<boolean> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      // Same rule as startWorkflow; a refusal reports false like any failed start.
      await this.assertMayStart(workflowRunner, name, '1.0.0');
      await workflowRunner?.startWorkflow(name, '1.0.0', data.input || {}, this.context);
      return true;
    } catch (error) {
      this.context.log('Error starting workflow (legacy)', { error, name, data }, 'error');
      return false;
    }
  }

  /**
   * Get combined error information for a specific workflow definition.
   * Merges ErrorHandler in-memory stats with execution history step-level failures from MongoDB.
   * @param workflowId - The workflow definition ID (e.g., 'kb.CollectSystemDocsWorkflow@1.0.0')
   * @returns Array of error objects with message, code, and stack
   */
  async getWorkflowErrors(workflowId: string): Promise<Array<{ message: string; code: string; stack?: string }>> {
    try {
      const workflowRunner = await this.getWorkflowRunner();
      const errors: Array<{ message: string; code: string; stack?: string }> = [];

      // A workflow the caller may not view has no errors to report, as if unknown.
      const registered = workflowRunner?.getWorkflowWithId(workflowId);
      if (registered && !(await this.isPermitted('view', registered as any))) return errors;
      const runs = this.runAccess();
      const scope = await runs.listScope();
      if (!scope) return errors;

      // 1. Get ErrorHandler in-memory stats (captures startWorkflow-level failures).
      // They are counted across every run of the workflow, so only those who see
      // every run of their client get them.
      const errorStats = (await runs.seesAllClientRuns()) ? workflowRunner?.getAllErrorStats() : null;
      if (errorStats) {
        const stats = errorStats.get(workflowId);
        if (stats) {
          errors.push({
            message: stats.message || `${stats.errorType} error (${stats.count} occurrence(s))`,
            code: stats.errorType || 'UNKNOWN',
            stack: stats.stack,
          });
        }
      }

      // 2. Get execution history step-level failures from MongoDB
      const lifecycleManager = workflowRunner?.getLifecycleManager();
      if (lifecycleManager) {
        const errorDetails = await lifecycleManager.getWorkflowErrorDetails(workflowId, 10, scope);
        for (const detail of errorDetails) {
          for (const step of detail.failedSteps) {
            const errorMessage = step.persistenceData?.message 
              || step.persistenceData?.error?.message
              || `Step ${step.stepId} failed (${step.statusLabel})`;
            errors.push({
              message: `[Instance ${detail.instanceId}] ${errorMessage}`,
              code: `STEP_FAILED_${step.stepId}`,
              stack: step.persistenceData?.stack || step.persistenceData?.error?.stack,
            });
          }
        }
      }

      return errors;
    } catch (error) {
      this.context.log('Error getting workflow errors', { error, workflowId }, 'error');
      return [];
    }
  }

  // ─── Workflow Definition CRUD ───────────────────────────────────────────────

  /**
   * Validate a workflow definition without saving it.
   */
  async validateWorkflowDefinition(
    definition: IWorkflowDefinitionInput
  ): Promise<IWorkflowValidationResult> {
    const errors: IWorkflowValidationError[] = [];
    const warnings: IWorkflowValidationError[] = [];

    if (!definition.nameSpace || definition.nameSpace.trim().length === 0) {
      errors.push({ field: 'nameSpace', message: 'nameSpace is required', code: 'REQUIRED' });
    }
    if (!definition.name || definition.name.trim().length === 0) {
      errors.push({ field: 'name', message: 'name is required', code: 'REQUIRED' });
    }
    if (!definition.version || definition.version.trim().length === 0) {
      errors.push({ field: 'version', message: 'version is required', code: 'REQUIRED' });
    }

    // Reject path traversal characters in identifiers
    const pathSegmentPattern = /^[a-zA-Z0-9_.\-]+$/;
    for (const field of ['nameSpace', 'name', 'version'] as const) {
      const value = definition[field];
      if (value && !pathSegmentPattern.test(value)) {
        errors.push({
          field,
          message: `${field} contains invalid characters. Only alphanumeric, dash, underscore, and dot are allowed.`,
          code: 'INVALID_CHARACTERS',
        });
      }
    }

    if (!definition.steps || definition.steps.length === 0) {
      errors.push({ field: 'steps', message: 'At least one step is required', code: 'REQUIRED' });
    }

    if (definition.steps) {
      const stepIds = new Set<string>();
      for (let i = 0; i < definition.steps.length; i++) {
        const step = definition.steps[i];
        if (!step.id) {
          errors.push({ field: `steps[${i}].id`, message: 'Step id is required', code: 'REQUIRED' });
        } else if (stepIds.has(step.id)) {
          errors.push({ field: `steps[${i}].id`, message: `Duplicate step id: ${step.id}`, code: 'DUPLICATE' });
        } else {
          stepIds.add(step.id);
        }
        if (!step.type) {
          errors.push({ field: `steps[${i}].type`, message: 'Step type is required', code: 'REQUIRED' });
        }
      }

      // R1 (REACTORY-302016408): a `wait_event` step must not declare `timeout`.
      // The engine matches an event subscription only for events published at or
      // after it was created (subscribeAsOf <= event.eventTime is a LOWER BOUND on
      // the event, not a deadline), so a timeout makes the wait deaf for its
      // duration and permanently discards the signal. Rejecting it HERE is what
      // makes saveWorkflowDefinition() return PARSE_ERROR before writing the file
      // and before attempting registration, instead of writing a definition that
      // silently stops being runnable. Same canonical message as the builder, the
      // YAML-document validator and YamlWorkflowExecutor.validateWorkflow.
      // See workflow/YamlFlow/validators/WaitEventTimeoutContract.ts.
      for (const violation of findWaitEventTimeoutViolations(definition.steps)) {
        errors.push({
          field: violation.path,
          code: WAIT_EVENT_TIMEOUT_CODE,
          message: waitEventTimeoutMessage(violation),
        });
      }

      // Validate designer connections reference existing steps
      if (definition.designer?.connections) {
        for (const conn of definition.designer.connections) {
          if (conn.sourceStepId && !stepIds.has(conn.sourceStepId)) {
            warnings.push({
              field: 'designer.connections',
              message: `Connection references unknown source step: ${conn.sourceStepId}`,
              code: 'UNKNOWN_STEP_REF',
            });
          }
          if (conn.targetStepId && !stepIds.has(conn.targetStepId)) {
            warnings.push({
              field: 'designer.connections',
              message: `Connection references unknown target step: ${conn.targetStepId}`,
              code: 'UNKNOWN_STEP_REF',
            });
          }
        }
      }
    }

    // The mark that lets shared runs start a platform workflow is an
    // operator's: set in a file on the server or in a module's registration,
    // never through the API.
    let metadata: unknown = (definition as any).metadata;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch { /* not JSON: carries no mark */ }
    }
    for (const path of sharedRunStartMarkPaths({ metadata })) {
      errors.push({ field: path, message: sharedRunStartMarkNotSettableMessage(path), code: SHARED_RUN_START_MARK_NOT_SETTABLE_CODE });
    }

    if (!definition.description) {
      warnings.push({ field: 'description', message: 'Description is recommended', code: 'RECOMMENDED' });
    }

    return {
      isValid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  /**
   * Save (create or update) a workflow definition to the YAML catalog.
   * Builds the YAML structure from the input, writes to the catalog directory,
   * and returns the definition via the standard load pipeline.
   */
  async saveWorkflowDefinition(
    definition: IWorkflowDefinitionInput
  ): Promise<IYamlWorkflowDefinitionResult> {
    const reserved = catalogNamespaceRefusal(definition?.nameSpace, definition?.name, definition?.version);
    if (reserved) return reserved;
    const validation = await this.validateWorkflowDefinition(definition);
    if (!validation.isValid) {
      return {
        nameSpace: definition.nameSpace,
        name: definition.name,
        version: definition.version,
        steps: [],
        loadStatus: 'PARSE_ERROR',
        errors: (validation.errors || []).map((e) => ({
          stage: 'VALIDATION' as const,
          message: e.message,
          code: e.code,
        })),
      };
    }

    const { writeFileSync, mkdirSync, existsSync, unlinkSync, readFileSync } = await import('fs');
    const path = await import('path');
    const YAML = await import('yaml');

    const reactoryData = process.env.REACTORY_DATA;
    if (!reactoryData) {
      return {
        nameSpace: definition.nameSpace,
        name: definition.name,
        version: definition.version,
        steps: [],
        loadStatus: 'NOT_FOUND',
        errors: [{ stage: 'FILE_RESOLVE' as const, message: 'REACTORY_DATA environment variable is not set' }],
      };
    }

    const { nameSpace, name, version } = definition;
    const targetDir = path.join(reactoryData, 'workflows', 'catalog', nameSpace, name, version);
    const targetFile = path.join(targetDir, `${name}.yaml`);

    // Defensively parse any field that arrived as a JSON string instead of a
    // native object. The GraphQL JSON scalar accepts both; older clients may
    // have stringified the value before sending it.
    const tryParseJson = (value: any): any => {
      if (typeof value !== 'string') return value;
      try { return JSON.parse(value); } catch { return value; }
    };

    // Build steps, separating designer metadata from step definitions
    const cleanSteps = definition.steps.map((step) => {
      const yamlStep: Record<string, any> = { id: step.id, type: step.type };
      if (step.name) yamlStep.name = step.name;
      if (step.description) yamlStep.description = step.description;
      if (step.enabled !== undefined) yamlStep.enabled = step.enabled;
      if (step.continueOnError !== undefined) yamlStep.continueOnError = step.continueOnError;
      if (step.timeout !== undefined) yamlStep.timeout = step.timeout;
      // retryPolicy was missing from this whitelist, so every save through this
      // path (designer, executeYamlWorkflow register:true) silently dropped it and
      // the step fell back to the engine default (4 attempts, 60 s apart).
      if (step.retryPolicy) yamlStep.retryPolicy = tryParseJson(step.retryPolicy);
      if (step.inputs) yamlStep.inputs = tryParseJson(step.inputs);
      if (step.outputs) yamlStep.outputs = tryParseJson(step.outputs);
      if (step.condition) yamlStep.condition = step.condition;
      if (step.dependsOn) yamlStep.dependsOn = tryParseJson(step.dependsOn);
      if (step.config) yamlStep.config = tryParseJson(step.config);
      if (step.steps) yamlStep.steps = step.steps;
      if (step.designer) yamlStep.designer = step.designer;
      return yamlStep;
    });

    // Separate ALL per-step designer metadata (incl. nested control-flow children)
    // out of the executable YAML and into a sibling <name>.design.yaml. This keeps
    // the workflow definition lean; the designer load pipeline merges it back.
    const stepDesigner: Record<string, any> = {};
    collectAndStripDesigner(cleanSteps, stepDesigner);

    // Filter out synthesized __start__ and __end__ steps from the executable YAML
    const executableSteps = cleanSteps.filter((s: any) => s.id !== '__start__' && s.id !== '__end__');

    try {
      if (!existsSync(targetDir)) {
        mkdirSync(targetDir, { recursive: true });
      }

      /**
       * A document to write into, guaranteed to have map contents.
       *
       * On yaml@1 (this repo's version) `new YAML.Document()` leaves
       * `contents === null`, and both `doc.set()` and `doc.delete()` then throw
       * "Expected a YAML collection as document contents". So every *new*
       * workflow definition failed to save — the method returned
       * loadStatus:'NOT_FOUND' with "Failed to write workflow file" — and only
       * updates to an already-existing file worked. (yaml@2 auto-creates the
       * map on set, which is why this reads as though it should work.)
       *
       * An existing file that is empty or holds a scalar parses to null
       * contents too, so the same initialisation covers that.
       */
      const emptyDocument = (): any => {
        const created = new YAML.Document();
        created.contents = YAML.createNode({});
        return created;
      };

      let doc: any;
      if (existsSync(targetFile)) {
        try {
          const originalContent = readFileSync(targetFile, 'utf8');
          doc = YAML.parseDocument(originalContent);
          if (doc?.contents == null) doc = emptyDocument();
        } catch (err) {
          doc = emptyDocument();
        }
      } else {
        doc = emptyDocument();
      }

      // Update top-level fields in AST to preserve comments and layout
      doc.set('nameSpace', nameSpace);
      doc.set('name', name);
      doc.set('version', version);

      if (definition.description) doc.set('description', definition.description);
      else doc.delete('description');

      if (definition.author) doc.set('author', definition.author);
      else doc.delete('author');

      if (definition.tags && definition.tags.length > 0) doc.set('tags', definition.tags);
      else doc.delete('tags');

      if (definition.inputs) doc.set('inputs', tryParseJson(definition.inputs));
      else doc.delete('inputs');

      if (definition.outputs) doc.set('outputs', tryParseJson(definition.outputs));
      else doc.delete('outputs');

      if (definition.variables) doc.set('variables', tryParseJson(definition.variables));
      else doc.delete('variables');

      if (definition.metadata) doc.set('metadata', tryParseJson(definition.metadata));
      else doc.delete('metadata');

      // Smart steps merge to preserve step-level comments
      let stepsSeq = doc.get('steps');
      if (!stepsSeq || stepsSeq.type !== 'SEQ') {
        doc.set('steps', executableSteps);
      } else {
        const existingMap = new Map<string, any>();
        stepsSeq.items.forEach((item: any) => {
          if (item && item.type === 'MAP') {
            const id = item.get('id');
            if (id) existingMap.set(id, item);
          }
        });

        const mergedItems: any[] = [];
        executableSteps.forEach((newStep) => {
          const existingStep = existingMap.get(newStep.id);
          if (existingStep) {
            const newKeys = Object.keys(newStep);
            const existingKeys = existingStep.items.map((pair: any) => pair.key.value);

            // Delete keys that are no longer present
            existingKeys.forEach((key: string) => {
              if (!newKeys.includes(key)) {
                existingStep.delete(key);
              }
            });

            // Set/update keys
            newKeys.forEach((key) => {
              existingStep.set(key, (newStep as any)[key]);
            });

            // Re-emit the (updated) existing node so its comments/layout survive.
            // Without this push the pre-existing step is dropped from the rebuilt
            // sequence — wiping every step that was already in the file on re-save.
            mergedItems.push(existingStep);
          } else {
            mergedItems.push(YAML.createNode(newStep));
          }
        });

        // mergedItems is ordered by executableSteps, so steps the user removed in
        // the designer are naturally absent (never pushed) and dropped here.
        stepsSeq.items = mergedItems;
      }
      // Serialize AST back to YAML text
      const yamlContent = doc.toString();
      writeFileSync(targetFile, yamlContent, 'utf8');

      // Persist designer metadata to a sibling <name>.design.yaml (or remove a
      // stale sidecar when there is no designer data). The executable YAML above
      // is kept free of any position/size/canvas/connection-geometry bloat.
      const designFile = path.join(targetDir, `${name}.design.yaml`);
      const hasDesigner = !!definition.designer || Object.keys(stepDesigner).length > 0;
      if (hasDesigner) {
        const designObject = {
          nameSpace,
          name,
          version,
          designer: definition.designer || null,
          steps: stepDesigner,
        };
        const connectionCount = definition.designer?.connections?.length || 0;
        const stepCount = Object.keys(stepDesigner).length;
        this.context.log(
          `[WorkflowDesigner Save] Saving designer sidecar for ${nameSpace}.${name}: ` +
          `writing ${connectionCount} connections, ${stepCount} step positions to ${designFile}`,
          { nameSpace, name, connectionCount, stepCount, designFile },
          'info'
        );
        const jsYaml = await import('js-yaml');
        writeFileSync(
          designFile,
          jsYaml.dump(designObject, { indent: 2, lineWidth: 120, noRefs: true, sortKeys: false }),
          'utf8'
        );
      } else if (existsSync(designFile)) {
        unlinkSync(designFile);
      }

      this.context.log(
        `Saved workflow definition ${nameSpace}.${name}@${version} to ${targetFile}`,
        { targetFile, designFile: hasDesigner ? designFile : undefined },
        'info'
      );

      // Ensure the workflow is registered in the runner so the load pipeline can find it.
      // This handles both the "create new workflow" case (not yet in registry) and the
      // "update existing workflow" case (already registered — no-op).
      try {
        const runner = await this.getWorkflowRunner();
        const existing = runner.getWorkflowByName(nameSpace, name, version);
        if (!existing) {
          runner.registerWorkflow({
            nameSpace,
            name,
            version,
            workflowType: 'YAML',
            location: targetFile,
            component: null,
            category: 'user',
            isActive: true,
            props: {},
          });
          this.context.log(
            `Registered new workflow ${nameSpace}.${name}@${version} in runner registry`,
            { targetFile },
            'info'
          );
        }
      } catch (regErr) {
        this.context.log(
          `Warning: could not register workflow ${nameSpace}.${name}@${version} after save: ${regErr instanceof Error ? regErr.message : String(regErr)}`,
          { regErr },
          'warn'
        );
      }

      // Return the definition through the standard load pipeline for consistency
      return this.getWorkflowYamlDefinition(nameSpace, name, version);
    } catch (err) {
      this.context.log(
        `Failed to save workflow definition ${nameSpace}.${name}@${version}: ${err instanceof Error ? err.message : String(err)}`,
        { targetFile, err },
        'error'
      );
      return {
        nameSpace,
        name,
        version,
        steps: [],
        loadStatus: 'NOT_FOUND',
        errors: [{
          stage: 'FILE_RESOLVE' as const,
          message: `Failed to write workflow file: ${err instanceof Error ? err.message : String(err)}`,
        }],
      };
    }
  }

  /**
   * Save raw YAML text verbatim to the YAML catalog.
   * Validates identifiers and YAML structure but does not validate step configs,
   * so template-variable inputs (e.g. url: ${input.apiUrl}) are always accepted.
   */
  async saveWorkflowYaml(
    nameSpace: string,
    name: string,
    version: string,
    yamlContent: string
  ): Promise<IYamlWorkflowDefinitionResult> {
    const pathSegmentPattern = /^[a-zA-Z0-9_.\-]+$/;
    for (const [field, value] of [['nameSpace', nameSpace], ['name', name], ['version', version]] as const) {
      if (!value || !pathSegmentPattern.test(value)) {
        return {
          nameSpace,
          name,
          version,
          steps: [],
          loadStatus: 'PARSE_ERROR',
          errors: [{ stage: 'VALIDATION' as const, message: `${field} contains invalid or missing characters. Only alphanumeric, dash, underscore, and dot are allowed.`, code: 'INVALID_CHARACTERS' }],
        };
      }
    }
    const reservedNamespace = catalogNamespaceRefusal(nameSpace, name, version);
    if (reservedNamespace) return reservedNamespace;

    const reactoryData = process.env.REACTORY_DATA;
    if (!reactoryData) {
      return {
        nameSpace, name, version, steps: [], loadStatus: 'NOT_FOUND',
        errors: [{ stage: 'FILE_RESOLVE' as const, message: 'REACTORY_DATA environment variable is not set' }],
      };
    }

    // Parse YAML to verify it is structurally valid before writing.
    let parsed: any;
    try {
      const yaml = await import('js-yaml');
      parsed = yaml.load(yamlContent);
    } catch (parseErr: any) {
      return {
        nameSpace, name, version, steps: [], loadStatus: 'PARSE_ERROR',
        errors: [{ stage: 'PARSE' as const, message: parseErr.message || String(parseErr), code: 'YAML_PARSE_ERROR' }],
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        nameSpace, name, version, steps: [], loadStatus: 'PARSE_ERROR',
        errors: [{ stage: 'PARSE' as const, message: 'YAML content must be a valid workflow object', code: 'INVALID_CONTENT' }],
      };
    }

    // A `wait_event` must not declare `timeout` (REACTORY-302016408). This raw-YAML
    // path deliberately skips step-config validation (template inputs are legal
    // here), but this particular key is not a permissive-syntax question: it makes
    // the wait deaf and destroys the signal, and the definition would then be
    // written and never become runnable (registration swallows the builder's
    // throw as a warning). Reject before writing so the caller sees why.
    const waitEventTimeouts = findWaitEventTimeoutViolations((parsed as any).steps);
    if (waitEventTimeouts.length > 0) {
      return {
        nameSpace, name, version, steps: [], loadStatus: 'PARSE_ERROR',
        errors: waitEventTimeouts.map((violation) => ({
          stage: 'VALIDATION' as const,
          message: waitEventTimeoutMessage(violation),
          code: WAIT_EVENT_TIMEOUT_CODE,
        })),
      };
    }

    const markPaths = sharedRunStartMarkPaths(parsed);
    if (markPaths.length > 0) {
      return {
        nameSpace, name, version, steps: [], loadStatus: 'PARSE_ERROR',
        errors: markPaths.map((markPath) => ({
          stage: 'VALIDATION' as const,
          message: sharedRunStartMarkNotSettableMessage(markPath),
          code: SHARED_RUN_START_MARK_NOT_SETTABLE_CODE,
        })),
      };
    }

    const path = await import('path');
    const { writeFileSync, mkdirSync, existsSync } = await import('fs');

    const targetDir = path.join(reactoryData, 'workflows', 'catalog', nameSpace, name, version);
    const targetFile = path.join(targetDir, `${name}.yaml`);

    try {
      if (!existsSync(targetDir)) {
        mkdirSync(targetDir, { recursive: true });
      }
      writeFileSync(targetFile, yamlContent, 'utf8');

      this.context.log(
        `Saved raw YAML for workflow ${nameSpace}.${name}@${version} to ${targetFile}`,
        { targetFile }, 'info'
      );

      // Register in runner if not already present.
      try {
        const runner = await this.getWorkflowRunner();
        const existing = runner.getWorkflowByName(nameSpace, name, version);
        if (!existing) {
          runner.registerWorkflow({
            nameSpace, name, version,
            workflowType: 'YAML',
            location: targetFile,
            component: null,
            category: 'user',
            isActive: true,
            props: {},
          });
        }
      } catch (regErr) {
        this.context.log(
          `Warning: could not register workflow ${nameSpace}.${name}@${version} after YAML save: ${regErr instanceof Error ? regErr.message : String(regErr)}`,
          { regErr }, 'warn'
        );
      }

      return this.getWorkflowYamlDefinition(nameSpace, name, version);
    } catch (err) {
      this.context.log(
        `Failed to write raw YAML for ${nameSpace}.${name}@${version}: ${err instanceof Error ? err.message : String(err)}`,
        { targetFile, err }, 'error'
      );
      return {
        nameSpace, name, version, steps: [], loadStatus: 'NOT_FOUND',
        errors: [{ stage: 'FILE_RESOLVE' as const, message: `Failed to write workflow file: ${err instanceof Error ? err.message : String(err)}` }],
      };
    }
  }

  /**
   * Delete a workflow definition from the YAML catalog.
   */
  async deleteWorkflowDefinition(
    nameSpace: string,
    name: string,
    version?: string
  ): Promise<IWorkflowOperationResult> {
    const pathSegmentPattern = /^[a-zA-Z0-9_.\-]+$/;
    for (const [field, value] of [['nameSpace', nameSpace], ['name', name], ['version', version]] as const) {
      if (value && !pathSegmentPattern.test(value)) {
        return { success: false, message: `${field} contains invalid characters` };
      }
    }
    const reservedNamespace = userNamespaceRefusal(nameSpace);
    if (reservedNamespace) return { success: false, message: reservedNamespace.message };

    const { unlinkSync, existsSync, readdirSync, rmdirSync } = await import('fs');
    const path = await import('path');

    const reactoryData = process.env.REACTORY_DATA;
    if (!reactoryData) {
      return { success: false, message: 'REACTORY_DATA environment variable is not set' };
    }

    const resolvedVersion = version || '1.0.0';
    const targetDir = path.join(reactoryData, 'workflows', 'catalog', nameSpace, name, resolvedVersion);

    // Search for the YAML file (could be .yaml or .yml)
    const extensions = ['.yaml', '.yml'];
    let targetFile: string | null = null;

    for (const ext of extensions) {
      const candidate = path.join(targetDir, `${name}${ext}`);
      if (existsSync(candidate)) {
        targetFile = candidate;
        break;
      }
    }

    if (!targetFile) {
      return { success: false, message: `Workflow definition ${nameSpace}.${name}@${resolvedVersion} not found in catalog` };
    }

    try {
      unlinkSync(targetFile);

      // Remove the designer sidecar (<name>.design.yaml) if present.
      const designFile = path.join(targetDir, `${name}.design.yaml`);
      if (existsSync(designFile)) {
        unlinkSync(designFile);
      }

      // Clean up empty version directory
      if (existsSync(targetDir) && readdirSync(targetDir).length === 0) {
        rmdirSync(targetDir);
      }

      this.context.log(
        `Deleted workflow definition ${nameSpace}.${name}@${resolvedVersion} from ${targetFile}`,
        { targetFile },
        'info'
      );

      return { success: true, message: `Workflow definition ${nameSpace}.${name}@${resolvedVersion} deleted` };
    } catch (err) {
      this.context.log(
        `Failed to delete workflow definition ${nameSpace}.${name}@${resolvedVersion}: ${err instanceof Error ? err.message : String(err)}`,
        { targetFile, err },
        'error'
      );
      return {
        success: false,
        message: `Failed to delete workflow file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}


export default  ReactoryWorkflowService;
