import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, property, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver'
import { 
  IReactoryWorkflowService,
  IWorkflowExecutionInput,
  IScheduleConfigInput,
  IUpdateScheduleInput,
  IWorkflowFilterInput,
  IInstanceFilterInput,
  IAuditFilterInput,
  IPaginationInput,
  IWorkflowHistoryFilter,
  IWorkflowHistoryPagination,
  WorkflowESStatus,
  IWorkflowDefinitionInput,
  IWorkflowRetentionInput,
} from '../../services/Workflow/types';
import { IWorkflowInstanceDocument } from '@reactory/server-modules/reactory-core/workflow/LifecycleManager';
import { IScheduleConfig, IScheduledWorkflow } from '@reactory/server-modules/reactory-core/workflow';
import { YamlWorkflowExecutor } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/YamlWorkflowExecutor';
import { WorkflowRunner } from '@reactory/server-modules/reactory-core/workflow/WorkflowRunner/WorkflowRunner';
import {
  resolveInstanceLogTarget,
  toCdnRelativePath,
} from '@reactory/server-modules/reactory-core/workflow/ArchiveManager';
import safeUrl from '@reactory/server-core/utils/url/safeUrl';
import Helpers from '@reactory/server-core/authentication/strategies/helpers';
import { ownershipFields } from '../../services/Workflow/ownedSchedules';
import { registeredWorkflowSecrets } from '../../services/Workflow/userDefinitions';
import { workflowOriginOf } from '../../services/Workflow/workflowAccess';
import { workflowBuildTier } from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowEntry';
import mongoose from 'mongoose';
import Organization from '@reactory/server-modules/reactory-core/models/Organization';
import BusinessUnit from '@reactory/server-modules/reactory-core/models/BusinessUnit';
import Team from '@reactory/server-modules/reactory-core/models/Team';



// IScheduleConfig imported for future use in schedule-related resolvers
// import { IScheduleConfig } from '@reactory/server-modules/reactory-core/workflow/Scheduler/Scheduler';


const getWorkflowService = (context: Reactory.Server.IReactoryContext): IReactoryWorkflowService => {
  return context.getService("core.ReactoryWorkflowService@1.0.0") as IReactoryWorkflowService;
}

/**
 * Roles that reach the schedule mutations and the caller's own schedule
 * queries: every signed-in user, plus the administrator roles for accounts
 * that hold them without USER. The workflow service makes the real decision.
 */
export const SCHEDULE_CHANGE_ROLES: string[] = ['USER', 'ADMIN', 'WORKFLOW_ADMIN'];

/**
 * Roles that reach the user-owned workflow definition queries and mutations:
 * every signed-in user. The workflow service decides: authoring needs
 * WORKFLOW_AUTHOR or a workflow administrator role in the current client, and
 * everything else the owner or a workflow administrator of the workflow's client.
 */
export const USER_WORKFLOW_ROLES: string[] = ['USER', 'ADMIN', 'WORKFLOW_ADMIN'];
/** Promotion to the trusted tier (WP-34): a first gate; the service decides by client. */
export const PROMOTION_ROLES: string[] = ['ADMIN', 'WORKFLOW_ADMIN'];

/** A list of ids, whatever shape it arrived in. */
const idsOf = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => String(item)) : []);

/** Loads documents of a model by id, in the order given; missing ones are left out. */
const loadByIds = async (model: any, ids: string[]): Promise<any[]> => {
  const valid = ids.filter((id) => /^[0-9a-fA-F]{24}$/.test(id));
  if (valid.length === 0) return [];
  const docs: any[] = await model.find({ _id: { $in: valid.map((id) => new mongoose.Types.ObjectId(id)) } }).then();
  return valid.map((id) => docs.find((doc) => String(doc._id) === id)).filter(Boolean);
};

/** The user with this id: the caller themself, else through the user service. */
const userById = async (id: string | null | undefined, context: Reactory.Server.IReactoryContext): Promise<any> => {
  if (!id) return null;
  if (String((context as any)?.user?._id ?? '') === String(id)) return context.user;
  const userService = context.getService<Reactory.Service.IReactoryUserService>('core.UserService@1.0.0');
  return userService ? userService.findUserById(String(id)) : null;
};

/** What a schedule says about its ownership, for the caller, whatever shape the service returned. */
const scheduleOwnership = (obj: any, context: Reactory.Server.IReactoryContext) =>
  ownershipFields(obj, (context as any)?.user?._id ? String((context as any).user._id) : null);

/**
 * The persisted termination code is a lower-case kebab token ('provider-error')
 * because it is also written to the instance document; the GraphQL enum exposes
 * SCREAMING_SNAKE. Map explicitly rather than relying on a default resolver —
 * an unknown token would otherwise become an invalid enum value and null out the
 * whole field.
 */
const TERMINATION_CODE_TO_ENUM: Record<string, string> = {
  crash: 'CRASH',
  oom: 'OOM',
  cancelled: 'CANCELLED',
  timeout: 'TIMEOUT',
  'provider-error': 'PROVIDER_ERROR',
  shutdown: 'SHUTDOWN',
  unknown: 'UNKNOWN',
};

const TERMINATION_SOURCE_TO_ENUM: Record<string, string> = {
  cancel: 'CANCEL',
  timeout: 'TIMEOUT',
  'dead-letter': 'DEAD_LETTER',
  provider: 'PROVIDER',
  step: 'STEP',
  process: 'PROCESS',
  shutdown: 'SHUTDOWN',
  owner: 'OWNER',
  derived: 'DERIVED',
};

/** Tolerant of absent/legacy values: never throw, always return null or a valid shape. */
const mapTerminationReason = (value: any): any => {
  if (!value || typeof value !== 'object' || !value.code) return null;
  return {
    code: TERMINATION_CODE_TO_ENUM[String(value.code)] || 'UNKNOWN',
    message: typeof value.message === 'string' ? value.message : '',
    time: value.time || null,
    source: TERMINATION_SOURCE_TO_ENUM[String(value.source)] || 'DERIVED',
    recorded: value.recorded !== false,
  };
};

/** Adds the derived `unresolved` flag the schema exposes. */
const mapSalvage = (value: any): any => {
  if (!value || typeof value !== 'object') return null;
  const resolved = !!value.publishedSha || !!value.salvageSha || !!value.acknowledgedAt;
  return {
    required: value.required === true,
    worktreePath: value.worktreePath ?? null,
    branch: value.branch ?? null,
    headSha: value.headSha ?? null,
    dirty: value.dirty ?? null,
    changedFileCount: value.changedFileCount ?? null,
    message: value.message ?? null,
    recordedAt: value.recordedAt || null,
    acknowledgedAt: value.acknowledgedAt ?? null,
    acknowledgedBy: value.acknowledgedBy ?? null,
    salvageSha: value.salvageSha ?? null,
    publishedSha: value.publishedSha ?? null,
    unresolved: value.required === true && !resolved,
  };
};

// @ts-ignore - this has to be called without the () as this throws an error in the decorator
@resolver
class WorkflowResolver {

  resolver: any;


  // System Status & Health Queries
  @roles(["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @query("workflowSystemStatus")
  async getSystemStatus(obj: any, params: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    return workflowService.getSystemStatus();
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @query("workflowMetrics") 
  async getWorkflowMetrics(obj: any, params: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowMetrics();
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @query("workflowConfigurations")
  async getWorkflowConfigurations(obj: any, params: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowConfigurations();
  }

  // Workflow Registry Queries
  @roles(["USER"], 'args.context')
  @query("workflows")
  async getWorkflows(
    obj: any,
    params: {
      filter?: IWorkflowFilterInput,
      pagination?: IPaginationInput,
      /**
       * Opt in to per-workflow execution statistics.
       *
       * Defaults to false because computing them aggregates the entire
       * workflow-instance collection. Callers that only need identity (id, name,
       * version) - e.g. the support-ticket AI action resolving the newest
       * definition to launch - must leave this off.
       */
      includeStatistics?: boolean,
      /** Override the stats cache lifetime in ms (0 disables caching). */
      statsMaxAgeMs?: number,
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);

    // Floor the cache-lifetime override. `statsMaxAgeMs: 0` means "rescan", and a
    // single rescan of a large instance collection costs ~50s. Coalescing limits
    // that to one at a time, but a caller could still drive back-to-back full
    // aggregations deliberately. Clamp the floor (and allow 0 only for an
    // administrator, who is expected to be diagnosing) so a routine WORKFLOW_OPERATOR
    // cannot turn one query into a sustained scan.
    const STATS_MIN_CACHE_MS = 5000;
    const requested = params.statsMaxAgeMs;
    let statsMaxAgeMs: number | undefined = requested;

    if (typeof requested === 'number') {
      // hasRole(clientId, role, organizationId?) - a single role per call.
      const partnerId = (context as any)?.partner?._id;
      const canForceRescan = typeof context?.user?.hasRole === 'function' && !!partnerId && (
        context.user.hasRole(partnerId, 'ADMIN') === true ||
        context.user.hasRole(partnerId, 'WORKFLOW_ADMIN') === true
      );
      statsMaxAgeMs = canForceRescan ? Math.max(requested, 0) : Math.max(requested, STATS_MIN_CACHE_MS);
    }

    return workflowService.getWorkflows(params.filter, params.pagination, {
      includeStatistics: params.includeStatistics === true,
      statsMaxAgeMs,
    });
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @query("workflowRegistry")
  async getWorkflowRegistry(obj: any, params: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowRegistry();
  }

  @roles(["USER"], 'args.context')
  @query("workflow")
  async getWorkflow(
    obj: any,
    params: {
      namespace: string,
      name: string
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflow(params.namespace, params.name);
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @query("workflowWithId")
  async getWorkflowWithId(
    obj: any,
    params: {
      id: string
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowWithId(params.id);
  }

  // YAML Workflow Definitions
  @roles(["USER"], 'args.context')
  @query("workflowYamlDefinition")
  async getWorkflowYamlDefinition(
    obj: any,
    params: {
      nameSpace: string,
      name: string,
      version?: string
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowYamlDefinition(params.nameSpace, params.name, params.version);
  }

  @query("workflowStepCatalog")
  async workflowStepCatalog(
    obj: any,
    _params: any,
    context: Reactory.Server.IReactoryContext
  ) {
    try {
      // The runner's shared registry has core defaults + module-discovered steps.
      const registry = WorkflowRunner.getInstance({}, context).getStepRegistry();
      return registry.getStepCatalog();
    } catch (error) {
      context.log('Error building workflow step catalog', { error }, 'error', 'WorkflowResolver');
      return [];
    }
  }

  // Workflow Instance Queries
  @roles(["USER"], 'args.context')
  @query("workflowInstances")
  async getWorkflowInstances(
    obj: any,
    params: {
      filter?: IInstanceFilterInput,
      pagination?: IPaginationInput
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowInstances(params.filter, params.pagination);
  }

  @roles(["USER"], 'args.context')
  @query("workflowInstance")
  async getWorkflowInstance(
    obj: any,
    params: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowInstance(params.id);
  }

  // Workflow Execution History Queries (MongoDB persistence)
  @roles(["USER"], 'args.context')
  @query("workflowExecutionHistory")
  async getWorkflowExecutionHistory(
    obj: any,
    params: {
      filter?: {
        workflowDefinitionId?: string;
        status?: number[];
        createdAfter?: Date;
        createdBefore?: Date;
        completedAfter?: Date;
        completedBefore?: Date;
        searchTerm?: string;
      };
      pagination?: {
        page?: number;
        limit?: number;
        sortField?: 'createTime' | 'completeTime' | 'workflowDefinitionId' | 'status';
        sortOrder?: 'ASC' | 'DESC';
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    
    // Map GraphQL filter to service filter
    const filter: IWorkflowHistoryFilter | undefined = params.filter ? {
      workflowDefinitionId: params.filter.workflowDefinitionId,
      status: params.filter.status?.map(s => s as WorkflowESStatus),
      createdAfter: params.filter.createdAfter,
      createdBefore: params.filter.createdBefore,
      completedAfter: params.filter.completedAfter,
      completedBefore: params.filter.completedBefore,
      searchTerm: params.filter.searchTerm,
    } : undefined;

    // Map GraphQL pagination to service pagination
    const pagination: IWorkflowHistoryPagination | undefined = params.pagination ? {
      page: params.pagination.page,
      limit: params.pagination.limit,
      sortField: params.pagination.sortField,
      sortOrder: params.pagination.sortOrder?.toLowerCase() as 'asc' | 'desc',
    } : undefined;

    return workflowService.getWorkflowHistory(filter, pagination);
  }

  @roles(["USER"], 'args.context')
  @query("workflowExecutionHistoryById")
  async getWorkflowExecutionHistoryById(
    obj: any,
    params: { instanceId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowHistoryById(params.instanceId);
  }

  @roles(["USER"], 'args.context')
  @query("workflowInstanceLogFileUrl")
  async getWorkflowInstanceLogFileUrl(
    obj: any,
    params: { instanceId: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<string | null> {
    const workflowService = getWorkflowService(context);
    // The service decides whether the caller may have this run's log: a run
    // they may not see gets no URL, exactly like a run with no log.
    const logAccess = await workflowService.getWorkflowInstanceLogAccess(params.instanceId);
    if (!logAccess?.permitted) return null;
    const dataRoot = process.env.REACTORY_DATA || process.env.APP_DATA_ROOT || '';

    // workflowDefinitionId format: "namespace.Name@version"; absent once the run
    // has been archived out of the live collection.
    const defId: string = logAccess.definitionId || '';

    // One decision, three outcomes: live file, archived file, or genuinely no
    // log. See ArchiveManager/logResolution for why that lives outside this
    // resolver (it is unit-tested there; this resolver's suite needs modules the
    // worktree may not have).
    const target = await resolveInstanceLogTarget({
      dataRoot,
      instanceId: params.instanceId,
      definitionId: defId || null,
    });

    // A null return means "this run has no log anywhere". An ARCHIVED run still
    // yields a URL, so callers can tell the two apart (B8). The archived file is
    // gzipped; the CDN handler for /workflows/archive/** decodes it, so the
    // browser's `fetch(url).then(r => r.text())` still sees plain text.
    if (target.status === 'missing' || !target.path) return null;

    const logPath = target.path;

    // The CDN serves APP_DATA_ROOT. A log outside it (a custom archiveRoot on
    // another volume) cannot be reached by express.static at all, so report
    // "no URL" rather than minting a URL that 404s. `toCdnRelativePath` is the
    // tested half of this assembly (N3).
    const relPath = toCdnRelativePath(dataRoot, logPath);
    if (!relPath) {
      context.log(
        'Workflow instance log is outside the served data root; no CDN URL can be built',
        { instanceId: params.instanceId, logPath, dataRoot },
        'warn',
        'WorkflowResolver',
      );
      return null;
    }

    // `/cdn/workflows/...` is NOT in the route-access exemption list, so the
    // browser's file fetch has to satisfy three gates on its own:
    //   1. the tenant-auth middleware (a valid client credential),
    //   2. the CDN router's passport guard, and
    //   3. the CDN's workflow file guards (`serveWorkflowFiles`,
    //      `serveArchivedWorkflowLog`), which serve a run's log only to a
    //      signed-in caller who may see that run, the same check as above.
    // A `fetch()` from the PWA cannot attach the headers the GraphQL client
    // normally sends, so the credentials must travel on the URL. Forward the
    // tenant credential the caller already used — the public key is the modern
    // browser credential and `validatePublicKey()` matches it against the
    // request Origin — and mint a short-lived JWT so the download is
    // attributable to the requesting user rather than the anonymous identity
    // the CDN router would otherwise assign.
    const headers = context?.request?.headers || {};
    const clientId = (headers['x-client-id'] as string) || '';
    const clientKey = (headers['x-client-key'] as string) || '';
    const clientPublicKey = (headers['x-client-public-key'] as string) || '';

    const query: string[] = [
      `x-client-id=${encodeURIComponent(clientId)}`,
      `x-client-key=${encodeURIComponent(clientKey)}`,
    ];

    if (clientPublicKey) {
      query.push(`x-client-public-key=${encodeURIComponent(clientPublicKey)}`);
    }

    if (context?.user) {
      // Signed out-of-band token (no `sid`): the CDN route is a plain file
      // fetch and session-revocation checks cannot see a token minted here, so
      // keep the window deliberately short rather than the 24h default.
      const authToken = Helpers.getJwtTokenForUser(context.user, {
        exp: Date.now() + 5 * 60 * 1000,
      });
      query.push(`auth_token=${encodeURIComponent(authToken)}`);
    }

    return safeUrl([
      process.env.CDN_ROOT || 'http://localhost:4000/cdn',
      `${relPath}?${query.join('&')}`,
    ]);
  }

  @roles(["USER"], 'args.context')
  @query("workflowExecutionHistoryByDefinitionId")
  async getWorkflowExecutionHistoryByDefinitionId(
    obj: any,
    params: {
      workflowDefinitionId: string;
      pagination?: {
        page?: number;
        limit?: number;
        sortField?: 'createTime' | 'completeTime' | 'workflowDefinitionId' | 'status';
        sortOrder?: 'ASC' | 'DESC';
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    
    const pagination: IWorkflowHistoryPagination | undefined = params.pagination ? {
      page: params.pagination.page,
      limit: params.pagination.limit,
      sortField: params.pagination.sortField,
      sortOrder: params.pagination.sortOrder?.toLowerCase() as 'asc' | 'desc',
    } : undefined;

    return workflowService.getWorkflowHistoryByDefinitionId(params.workflowDefinitionId, pagination);
  }

  @roles(["USER"], 'args.context')
  @query("searchWorkflowExecutionHistory")
  async searchWorkflowExecutionHistory(
    obj: any,
    params: {
      searchTerm: string;
      pagination?: {
        page?: number;
        limit?: number;
        sortField?: 'createTime' | 'completeTime' | 'workflowDefinitionId' | 'status';
        sortOrder?: 'ASC' | 'DESC';
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    
    const pagination: IWorkflowHistoryPagination | undefined = params.pagination ? {
      page: params.pagination.page,
      limit: params.pagination.limit,
      sortField: params.pagination.sortField,
      sortOrder: params.pagination.sortOrder?.toLowerCase() as 'asc' | 'desc',
    } : undefined;

    return workflowService.searchWorkflowHistory(params.searchTerm, pagination);
  }

  @roles(["USER"], 'args.context')
  @query("recentWorkflowExecutions")
  async getRecentWorkflowExecutions(
    obj: any,
    params: { limit?: number },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getRecentWorkflowExecutions(params.limit || 10);
  }

  @roles(["USER"], 'args.context')
  @query("workflowExecutionStats")
  async getWorkflowExecutionStats(
    obj: any,
    params: any,
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowExecutionStats();
  }

  // Workflow Schedule Queries
  @roles(["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @query("workflowSchedules")
  async getWorkflowSchedules(
    obj: any,
    params: {
      filter?: IWorkflowFilterInput,
      pagination?: IPaginationInput
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowSchedules(params.pagination);
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @query("workflowSchedule")
  async getWorkflowSchedule(
    obj: any,
    params: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowSchedulesForWorkflowId(params.id);
  }

  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @query("myWorkflowSchedules")
  async getMyWorkflowSchedules(
    obj: any,
    params: { pagination?: IPaginationInput },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).getMyWorkflowSchedules(params?.pagination);
  }

  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @query("myWorkflowSchedule")
  async getMyWorkflowSchedule(
    obj: any,
    params: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).getMyWorkflowSchedule(params.id);
  }

  // Audit and Monitoring Queries
  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @query("workflowAuditLog")
  async getWorkflowAuditLog(
    obj: any,
    params: {
      filter?: IAuditFilterInput,
      pagination?: IPaginationInput
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowAuditLog(params.filter, params.pagination);
  }

  // Legacy Query
  @roles(["USER"], 'args.context')
  @query("workflowStatus")
  async getWorkflowStatus(
    obj: any,
    params: { name: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    return workflowService.getWorkflowStatus(params.name);
  }

  // MUTATIONS

  // Workflow Execution Mutations
  @roles(["USER"], 'args.context')
  @mutation("startWorkflow")
  async startWorkflow(
    obj: any,
    params: {
      workflowId: string,
      input?: IWorkflowExecutionInput
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.startWorkflow(params.workflowId, params.input);
    } catch (error) {
      context.log('Error starting workflow', { error, params }, 'error', 'WorkflowResolver');
      throw error;
    }
  }

  // Instance Management Mutations
  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("pauseWorkflowInstance")
  async pauseWorkflowInstance(
    obj: any,
    params: { instanceId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.pauseWorkflowInstance(params.instanceId);
    } catch (error) {
      context.log('Error pausing workflow instance', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to pause workflow instance: ${error.message}`
      };
    }
  }

  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("resumeWorkflowInstance")
  async resumeWorkflowInstance(
    obj: any,
    params: { instanceId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.resumeWorkflowInstance(params.instanceId);
    } catch (error) {
      context.log('Error resuming workflow instance', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to resume workflow instance: ${error.message}`
      };
    }
  }

  /**
   * Record worktree salvage facts for a terminated run. The engine never runs
   * `git`; the owner of the worktree reports the facts here and the instance row
   * is then protected from deletion until the record is resolved.
   */
  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("recordWorkflowInstanceSalvage")
  async recordWorkflowInstanceSalvage(
    obj: any,
    params: { instanceId: string; input: any },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.recordWorkflowSalvage(params.instanceId, params.input || {});
    } catch (error: any) {
      context.log('Error recording workflow salvage', { error, params }, 'error', 'WorkflowResolver');
      return { success: false, message: `Failed to record salvage: ${error.message}` };
    }
  }

  /**
   * Resolve a salvage record (commit SHA, published SHA, or explicit
   * acknowledgement) so the instance can be cleaned up.
   */
  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("acknowledgeWorkflowInstanceSalvage")
  async acknowledgeWorkflowInstanceSalvage(
    obj: any,
    params: { instanceId: string; note?: string; salvageSha?: string; publishedSha?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.acknowledgeWorkflowSalvage(params.instanceId, {
        acknowledgedBy: (context as any)?.user?.email || 'unknown',
        note: params.note,
        salvageSha: params.salvageSha,
        publishedSha: params.publishedSha,
      });
    } catch (error: any) {
      context.log('Error acknowledging workflow salvage', { error, params }, 'error', 'WorkflowResolver');
      return { success: false, message: `Failed to acknowledge salvage: ${error.message}` };
    }
  }

  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("cancelWorkflowInstance")
  async cancelWorkflowInstance(
    obj: any,
    params: { instanceId: string; reason?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      // The reason is persisted as the instance's termination reason, so an
      // operator cancel carries the operator's explanation into the history.
      // Kept as a one-argument call when no reason is supplied, so the existing
      // calling contract (and every caller that asserts on it) is unchanged.
      return params.reason
        ? await workflowService.cancelWorkflowInstance(params.instanceId, params.reason)
        : await workflowService.cancelWorkflowInstance(params.instanceId);
    } catch (error) {
      context.log('Error cancelling workflow instance', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to cancel workflow instance: ${error.message}`
      };
    }
  }

  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("publishWorkflowEvent")
  async publishWorkflowEvent(
    obj: any,
    params: { eventName: string; eventKey: string; eventData?: any },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.publishWorkflowEvent(params.eventName, params.eventKey, params.eventData);
    } catch (error) {
      context.log('Error publishing workflow event', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to publish workflow event: ${error.message}`
      };
    }
  }

  @roles(["WORKFLOW_ADMIN", "WORKFLOW_OPERATOR"], 'args.context')
  @mutation("signalWorkflowInstance")
  async signalWorkflowInstance(
    obj: any,
    params: { instanceId: string; stepId?: string; eventData?: any },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.signalWorkflowInstance(params.instanceId, params.eventData, params.stepId);
    } catch (error) {
      context.log('Error signalling workflow instance', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to signal workflow instance: ${error.message}`
      };
    }
  }

  // Schedule Management Mutations
  //
  // Open to every signed-in user (SCHEDULE_CHANGE_ROLES); the workflow service
  // decides who may create, change, start, stop or delete which schedule.
  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @mutation("createWorkflowSchedule")
  async createWorkflowSchedule(
    obj: any,
    params: { config: IScheduleConfigInput },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.createWorkflowSchedule(params.config);
    } catch (error) {
      context.log('Error creating workflow schedule', { error, params }, 'error', 'WorkflowResolver');
      throw error;
    }
  }

  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @mutation("updateWorkflowSchedule")
  async updateWorkflowSchedule(
    obj: any,
    params: {
      scheduleId: string,
      updates: IUpdateScheduleInput
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.updateWorkflowSchedule(params.scheduleId, params.updates);
    } catch (error) {
      context.log('Error updating workflow schedule', { error, params }, 'error', 'WorkflowResolver');
      throw error;
    }
  }

  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @mutation("deleteWorkflowSchedule")
  async deleteWorkflowSchedule(
    obj: any,
    params: { scheduleId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.deleteWorkflowSchedule(params.scheduleId);
    } catch (error: Error) {
      context.log('Error deleting workflow schedule', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to delete workflow schedule: ${error.message}`
      };
    }
  }

  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @mutation("startSchedule")
  async startSchedule(
    obj: any,
    params: { scheduleId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.startSchedule(params.scheduleId);
    } catch (error: Error) {
      context.log('Error starting workflow schedule', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to start workflow schedule: ${error.message}`
      };
    }
  }

  @roles(SCHEDULE_CHANGE_ROLES, 'args.context')
  @mutation("stopSchedule")
  async stopSchedule(
    obj: any,
    params: { scheduleId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.stopSchedule(params.scheduleId);
    } catch (error: Error) {
      context.log('Error stopping workflow schedule', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to stop workflow schedule: ${error.message}`
      };
    }
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("reloadSchedules")
  async reloadSchedules(
    obj: any,
    params: any,
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.reloadSchedules();
    } catch (error: Error) {
      context.log('Error reloading workflow schedules', { error }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to reload workflow schedules: ${error.message}`
      };
    }
  }

  // Workflow Execution History Management Mutations
  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("deleteWorkflowExecutionHistory")
  async deleteWorkflowExecutionHistory(
    obj: any,
    params: { instanceId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.deleteWorkflowHistory(params.instanceId);
    } catch (error: Error) {
      context.log('Error deleting workflow execution history', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to delete workflow execution history: ${error.message}`
      };
    }
  }

  /**
   * Time-scoped retention sweep of terminal workflow instances.
   *
   * Deliberately ADMIN/WORKFLOW_ADMIN only: it removes history. `dryRun` reports
   * the impact without deleting, which is the intended first call in an
   * unfamiliar environment.
   */
  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("sweepWorkflowInstances")
  async sweepWorkflowInstances(
    obj: any,
    params: { input: IWorkflowRetentionInput },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.sweepWorkflowInstances(params.input);
    } catch (error: any) {
      context.log('Error sweeping workflow instances', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Retention sweep failed: ${error?.message || String(error)}`,
        matched: 0,
        deleted: 0,
        batches: 0,
        hasMore: false,
        cutoff: new Date().toISOString(),
        statuses: [],
        dryRun: params?.input?.dryRun === true,
        durationMs: 0,
      };
    }
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("deleteWorkflowExecutionHistoryBatch")
  async deleteWorkflowExecutionHistoryBatch(
    obj: any,
    params: { instanceIds: string[] },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.deleteWorkflowHistoryBatch(params.instanceIds);
    } catch (error: Error) {
      context.log('Error deleting workflow execution history batch', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to delete workflow execution history batch: ${error.message}`
      };
    }
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("clearWorkflowExecutionHistory")
  async clearWorkflowExecutionHistory(
    obj: any,
    params: { workflowDefinitionId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.clearWorkflowHistory(params.workflowDefinitionId);
    } catch (error: Error) {
      context.log('Error clearing workflow execution history', { error, params }, 'error', 'WorkflowResolver');
      return {
        success: false,
        message: `Failed to clear workflow execution history: ${error.message}`
      };
    }
  }

  // Legacy Mutation
  @roles(["USER"], 'args.context')
  @mutation("startWorkflowLegacy")
  async startWorkflowLegacy(
    obj: any,
    params: {
      name: string,
      data: any
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.startWorkflowLegacy(params.name, params.data);
    } catch (error: Error) {
      context.log('Error starting workflow (legacy)', { error, params }, 'error', 'WorkflowResolver');
      return false;
    }
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("saveWorkflowDefinition")
  async saveWorkflowDefinition(
    obj: any,
    params: { definition: IWorkflowDefinitionInput },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.saveWorkflowDefinition(params.definition);
    } catch (error: any) {
      context.log('Error saving workflow definition', { error, params }, 'error', 'WorkflowResolver');
      return {
        id: '',
        name: params.definition.name,
        nameSpace: params.definition.nameSpace,
        version: params.definition.version,
        loadStatus: 'NOT_FOUND',
        raw: null,
        definition: null,
        designer: null,
      };
    }
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("saveWorkflowYaml")
  async saveWorkflowYaml(
    obj: any,
    params: { input: { nameSpace: string; name: string; version: string; yamlContent: string } },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      const { nameSpace, name, version, yamlContent } = params.input;
      return await workflowService.saveWorkflowYaml(nameSpace, name, version, yamlContent);
    } catch (error: any) {
      context.log('Error saving raw YAML workflow', { error, params }, 'error', 'WorkflowResolver');
      return {
        nameSpace: params.input.nameSpace,
        name: params.input.name,
        version: params.input.version,
        steps: [],
        loadStatus: 'NOT_FOUND',
        errors: [{ stage: 'FILE_RESOLVE', message: `Save failed: ${error.message}`, code: 'SAVE_ERROR' }],
      };
    }
  }

  @roles(["ADMIN", "WORKFLOW_ADMIN"], 'args.context')
  @mutation("deleteWorkflowDefinition")
  async deleteWorkflowDefinition(
    obj: any,
    params: { nameSpace: string; name: string; version?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.deleteWorkflowDefinition(params.nameSpace, params.name, params.version);
    } catch (error: any) {
      context.log('Error deleting workflow definition', { error, params }, 'error', 'WorkflowResolver');
      return { success: false, message: `Error deleting workflow definition: ${error.message}` };
    }
  }

  @roles(["USER"], 'args.context')
  @mutation("validateWorkflowDefinition")
  async validateWorkflowDefinition(
    obj: any,
    params: { definition: IWorkflowDefinitionInput },
    context: Reactory.Server.IReactoryContext
  ) {
    const workflowService = getWorkflowService(context);
    try {
      return await workflowService.validateWorkflowDefinition(params.definition);
    } catch (error: any) {
      context.log('Error validating workflow definition', { error, params }, 'error', 'WorkflowResolver');
      return {
        valid: false,
        errors: [{ field: 'definition', message: `Validation failed: ${error.message}`, code: 'VALIDATION_ERROR' }],
        warnings: [],
      };
    }
  }

  // ── User-owned workflow definitions (WP-32) ─────────────────────────────
  // Open to every signed-in user (USER_WORKFLOW_ROLES); the workflow service
  // decides. Errors are rethrown, so "not found" and refusals reach the caller.

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @query("userWorkflows")
  async getUserWorkflows(
    obj: any,
    params: { filter?: any; pagination?: IPaginationInput },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).getUserWorkflows(params.filter, params.pagination);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @query("userWorkflow")
  async getUserWorkflow(
    obj: any,
    params: { nameSpace: string; name: string },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).getUserWorkflow(params.nameSpace, params.name);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("createUserWorkflow")
  async createUserWorkflow(obj: any, params: { input: any }, context: Reactory.Server.IReactoryContext) {
    return getWorkflowService(context).createUserWorkflow(params.input);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("saveUserWorkflowDraft")
  async saveUserWorkflowDraft(
    obj: any,
    params: { nameSpace: string; name: string; input: any },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).saveUserWorkflowDraft(params.nameSpace, params.name, params.input);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("publishUserWorkflow")
  async publishUserWorkflow(
    obj: any,
    params: { nameSpace: string; name: string; version?: string | null },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).publishUserWorkflow(params.nameSpace, params.name, params.version);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("disableUserWorkflow")
  async disableUserWorkflow(
    obj: any,
    params: { nameSpace: string; name: string; version?: string | null },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).disableUserWorkflow(params.nameSpace, params.name, params.version);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("enableUserWorkflow")
  async enableUserWorkflow(
    obj: any,
    params: { nameSpace: string; name: string; version?: string | null },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).enableUserWorkflow(params.nameSpace, params.name, params.version);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("deleteUserWorkflow")
  async deleteUserWorkflow(
    obj: any,
    params: { nameSpace: string; name: string },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).deleteUserWorkflow(params.nameSpace, params.name);
  }

  @roles(USER_WORKFLOW_ROLES, 'args.context')
  @mutation("setUserWorkflowAccess")
  async setUserWorkflowAccess(
    obj: any,
    params: { nameSpace: string; name: string; access: any },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).setUserWorkflowAccess(params.nameSpace, params.name, params.access);
  }

  // Step approval in shared runs of promoted workflows (WP-37). Any signed-in
  // user may ask; the workflow service decides who may see and answer each
  // request, and tells anyone else it does not exist.

  @roles(["USER"], 'args.context')
  @query("workflowStepApprovals")
  async workflowStepApprovals(
    obj: any,
    params: Record<string, never>,
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).getStepApprovals();
  }

  @roles(["USER"], 'args.context')
  @query("workflowStepApproval")
  async workflowStepApproval(
    obj: any,
    params: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).getStepApproval(params.id);
  }

  @roles(["USER"], 'args.context')
  @mutation("answerWorkflowStepApproval")
  async answerWorkflowStepApproval(
    obj: any,
    params: { id: string; decision: string; reason?: string | null },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).answerStepApproval(params.id, params.decision, params.reason);
  }

  // Promotion to the trusted tier (WP-34). Workflow administrators only; the
  // workflow service checks the client and answers "not found" to anyone who
  // may not manage the workflow.

  @roles(PROMOTION_ROLES, 'args.context')
  @mutation("promoteUserWorkflow")
  async promoteUserWorkflow(
    obj: any,
    params: { nameSpace: string; name: string; contentHash: string; note?: string | null },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).promoteUserWorkflow(params.nameSpace, params.name, params.contentHash, params.note);
  }

  @roles(PROMOTION_ROLES, 'args.context')
  @mutation("withdrawUserWorkflowPromotion")
  async withdrawUserWorkflowPromotion(
    obj: any,
    params: { nameSpace: string; name: string; version: string; reason: string },
    context: Reactory.Server.IReactoryContext
  ) {
    return getWorkflowService(context).withdrawUserWorkflowPromotion(params.nameSpace, params.name, params.version, params.reason);
  }

  @property("UserWorkflowPromotion", "promotedBy")
  async promotionPromotedBy(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    return obj?.promotedById ? userById(obj.promotedById, context) : null;
  }

  @property("UserWorkflowPromotion", "withdrawnBy")
  async promotionWithdrawnBy(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    return obj?.withdrawnById ? userById(obj.withdrawnById, context) : null;
  }

  // RegisteredWorkflow fields for ownership and sharing.

  @property("RegisteredWorkflow", "origin")
  registeredWorkflowOrigin(obj: any) {
    return workflowOriginOf(obj).toUpperCase();
  }

  @property("RegisteredWorkflow", "owner")
  async registeredWorkflowOwner(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    return workflowOriginOf(obj) === 'user' ? userById(obj?.ownerId, context) : null;
  }

  @property("RegisteredWorkflow", "trustTier")
  registeredWorkflowTrustTier(obj: any) {
    return workflowBuildTier(obj) === 'restricted' ? 'RESTRICTED' : 'TRUSTED';
  }

  @property("RegisteredWorkflow", "myPermissions")
  async registeredWorkflowPermissions(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    return getWorkflowService(context).getRegisteredWorkflowPermissions(obj);
  }

  @property("RegisteredWorkflow", "requiredSecrets")
  registeredWorkflowSecrets(obj: any) {
    return registeredWorkflowSecrets(obj);
  }

  @property("RegisteredWorkflow", "access")
  async registeredWorkflowAccess(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    return getWorkflowService(context).getRegisteredWorkflowAccess(obj);
  }

  @property("UserWorkflow", "owner")
  async userWorkflowOwner(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    return userById(obj?.ownerId, context);
  }

  // WorkflowAccess: the service returns ids; the object fields load them.

  @property("WorkflowAccess", "organizationIds")
  accessOrganizationIds(obj: any) {
    return idsOf(obj?.organizations);
  }

  @property("WorkflowAccess", "businessUnitIds")
  accessBusinessUnitIds(obj: any) {
    return idsOf(obj?.businessUnits);
  }

  @property("WorkflowAccess", "teamIds")
  accessTeamIds(obj: any) {
    return idsOf(obj?.teams);
  }

  @property("WorkflowAccess", "userIds")
  accessUserIds(obj: any) {
    return idsOf(obj?.users);
  }

  @property("WorkflowAccess", "organizations")
  async accessOrganizations(obj: any) {
    return loadByIds(Organization, idsOf(obj?.organizations));
  }

  @property("WorkflowAccess", "businessUnits")
  async accessBusinessUnits(obj: any) {
    return loadByIds(BusinessUnit, idsOf(obj?.businessUnits));
  }

  @property("WorkflowAccess", "teams")
  async accessTeams(obj: any) {
    return loadByIds(Team, idsOf(obj?.teams));
  }

  @property("WorkflowAccess", "users")
  async accessUsers(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    const users = await Promise.all(idsOf(obj?.users).map((id) => userById(id, context)));
    return users.filter(Boolean);
  }

  @property("WorkflowStepCatalogEntry", "trust")
  stepCatalogTrust(obj: any) {
    return obj?.trust === 'safe' ? 'SAFE' : 'PRIVILEGED';
  }

  @property("WorkflowStepCatalogEntry", "acceptsSecrets")
  stepCatalogAcceptsSecrets(obj: any) {
    return obj?.acceptsSecrets === true;
  }

  // PROPERTY RESOLVERS

  // These property resolvers can be used to resolve nested fields on workflow objects
  // if needed for more complex GraphQL relationships

  @property("WorkflowInstance", "id")
  instanceId(obj: any) {
    return obj._id || obj.id;
  }

  @property("WorkflowInstance", "createdBy")
  async instanceCreatedBy(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    // If createdBy is populated, return it, otherwise fetch user data
    if (typeof obj.createdBy === 'object') {
      return obj.createdBy;
    }
    
    // Fetch user by ID if needed
    const userService = context.getService('core.UserService@1.0.0');
    if (userService && obj.createdBy) {
      return userService.getUserById(obj.createdBy);
    }
    
    return null;
  }

  @property("WorkflowInstance", "name")
  instanceName(obj: any) {
    if (obj.name) return obj.name;
    // In-memory instances have workflowId like "ns.Name@ver"
    // History items have workflowDefinitionId like "ns.Name@ver"
    const fqn = obj.workflowId || obj.workflowDefinitionId || '';
    const [nsName] = fqn.split('@');
    const parts = nsName.split('.');
    return parts.length > 1 ? parts.slice(1).join('.') : parts[0] || '';
  }

  @property("WorkflowInstance", "nameSpace")
  instanceNameSpace(obj: any) {
    if (obj.nameSpace) return obj.nameSpace;
    const fqn = obj.workflowId || obj.workflowDefinitionId || '';
    const [nsName] = fqn.split('@');
    const parts = nsName.split('.');
    return parts.length > 1 ? parts[0] : '';
  }

  @property("WorkflowInstance", "version")
  instanceVersion(obj: any) {
    // M11 — the engine now persists the semantic version verbatim, so this is a plain
    // read. The former String() coercion and id-reparse fallback existed only because
    // the engine stored a truncated major integer. The fqn fallback is retained solely
    // for instances persisted BEFORE the M11 migration, whose version may be absent.
    if (obj.version) return obj.version;
    const fqn = obj.workflowId || obj.workflowDefinitionId || '';
    const atIdx = fqn.lastIndexOf('@');
    return atIdx > -1 ? fqn.substring(atIdx + 1) : '1.0.0';
  }

  @property("WorkflowInstance", "startTime")
  instanceStartTime(obj: any) {
    return obj.startTime || obj.startedAt || obj.createTime || null;
  }

  @property("WorkflowInstance", "endTime")
  instanceEndTime(obj: any) {
    return obj.endTime || obj.completedAt || obj.completeTime || null;
  }

  @property("WorkflowInstance", "duration")
  instanceDuration(obj: any) {
    if (obj.duration != null) return obj.duration;
    const start = obj.startTime || obj.startedAt || obj.createTime;
    const end = obj.endTime || obj.completedAt || obj.completeTime;
    if (start && end) return new Date(end).getTime() - new Date(start).getTime();
    return null;
  }

  // ─── Termination reason / last activity / salvage ──────────────────────────

  @property("WorkflowInstance", "terminationReason")
  instanceTerminationReason(obj: any) {
    return mapTerminationReason(obj?.terminationReason);
  }

  @property("WorkflowInstance", "lastActivity")
  instanceLastActivity(obj: any) {
    return obj?.lastActivity || null;
  }

  @property("WorkflowInstance", "salvage")
  instanceSalvage(obj: any) {
    return mapSalvage(obj?.salvage);
  }

  @property("WorkflowExecutionHistory", "terminationReason")
  historyTerminationReason(obj: any) {
    return mapTerminationReason(obj?.terminationReason);
  }

  @property("WorkflowExecutionHistory", "lastActivity")
  historyLastActivity(obj: any) {
    return obj?.lastActivity || null;
  }

  @property("WorkflowExecutionHistory", "salvage")
  historySalvage(obj: any) {
    return mapSalvage(obj?.salvage);
  }

  @property("WorkflowSchedule", "id")
  scheduleId(obj: any) {
    return obj.id || obj._id || obj.config?.id || obj.config?._id || '';
  }

  @property("WorkflowSchedule", "name")
  scheduleName(obj: any) {
    return obj.name || obj.config?.name || '';
  }

  @property("WorkflowSchedule", "description")
  scheduleDescription(obj: any) {
    return obj.description || obj.config?.description || null;
  }

  @property("WorkflowSchedule", "schedule")
  scheduleSettings(obj: any) {
    return obj.schedule || obj.config?.schedule || null;
  }

  @property("WorkflowSchedule", "enabled")
  scheduleEnabled(obj: any) {
    if (obj.enabled !== undefined) return obj.enabled;
    if (obj.config?.enabled !== undefined) return obj.config.enabled;
    if (obj.config?.schedule?.enabled !== undefined) return obj.config.schedule.enabled;
    return true;
  }

  @property("WorkflowSchedule", "kind")
  scheduleKind(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    return scheduleOwnership(obj, context).kind;
  }

  @property("WorkflowSchedule", "source")
  scheduleSource(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    return scheduleOwnership(obj, context).source;
  }

  @property("WorkflowSchedule", "isMine")
  scheduleIsMine(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    return scheduleOwnership(obj, context).isMine;
  }

  @property("WorkflowSchedule", "secretNames")
  scheduleSecretNames(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    return scheduleOwnership(obj, context).secretNames;
  }

  @property("WorkflowSchedule", "disabledReason")
  scheduleDisabledReason(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    return scheduleOwnership(obj, context).disabledReason;
  }

  /**
   * The owner of a personal schedule. Whoever sees the schedule may see its
   * owner: the owner, or a workflow administrator of its client.
   */
  @property("WorkflowSchedule", "owner")
  async scheduleOwner(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const { ownerId } = scheduleOwnership(obj, context);
    if (!ownerId) return null;
    if (String((context as any)?.user?._id ?? '') === ownerId) return context.user;
    const userService = context.getService<Reactory.Service.IReactoryUserService>('core.UserService@1.0.0');
    return userService ? userService.findUserById(ownerId) : null;
  }

  @property("WorkflowSchedule", "createdBy")
  async scheduleCreatedBy(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const createdBy = obj.createdBy || obj.config?.createdBy;
    if (typeof createdBy === 'object') {
      return createdBy;
    }
    
    // Fetch user by ID if needed
    const userService = context.getService<Reactory.Service.IReactoryUserService>('core.UserService@1.0.0');
    if (userService && createdBy) {
      return userService.findUserById(createdBy);
    }
    
    return null;
  }

  @property("RegisteredWorkflow", "id")
  workflowId(obj: any) {
    return obj.id || `${obj.nameSpace}.${obj.name}@${obj.version}`;
  }

  @property("RegisteredWorkflow", "dependencies")
  async workflowDependencies(obj: any) {
    // Ensure dependencies are properly formatted
    return obj.dependencies || [];
  }

  @property("RegisteredWorkflow", "errors")
  async workflowErrors(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    const workflowId = obj.id || `${obj.nameSpace}.${obj.name}@${obj.version}`;

    try {
      return await workflowService.getWorkflowErrors(workflowId);
    } catch (error) {
      context.log('Error fetching errors for workflow', { error, workflowId }, 'error', 'WorkflowResolver');
      return [];
    }
  }

  @property("RegisteredWorkflow", "schedules")
  async workflowSchedules(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    
    // Build the workflow ID from the object properties
    const workflowId = obj.id || `${obj.nameSpace}.${obj.name}@${obj.version}`;
    
    try {
      const result = await workflowService.getWorkflowSchedulesForWorkflowId(workflowId);
      return result;
    } catch (error) {
      context.log('Error fetching schedules for workflow', { error, workflowId }, 'error', 'WorkflowResolver');
      return [];
    }
  }

  @property("RegisteredWorkflow", "instances")
  async workflowInstances(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const { id } = obj;
    try {
      const workflowService = getWorkflowService(context);
      const pagedInstances = await workflowService.getWorkflowInstances({ id });
      return pagedInstances.instances || [];
    } catch (error) {
      context.log('Error fetching instances for workflow', { error, id }, 'error', 'WorkflowResolver');
      return [];
    }
  }

  @property("RegisteredWorkflow", "status")
  async workflowStatus(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    if(obj.status) {
      return obj.status;
    }

    const workflowService = getWorkflowService(context);
    const status = await workflowService.getWorkflowStatus(obj._id || obj.id);
    return status.status;
  }

  @property("RegisteredWorkflow", "executionHistory")
  async workflowExecutionHistory(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const workflowService = getWorkflowService(context);
    
    // Build the workflow definition ID from the object properties
    const workflowDefinitionId = obj.id || `${obj.nameSpace}.${obj.name}@${obj.version}`;
    
    try {
      const result = await workflowService.getWorkflowHistoryByDefinitionId(workflowDefinitionId, {
        page: 1,
        limit: 10,
        sortOrder: 'desc'
      });
      return result.instances || [];
    } catch (error) {
      context.log('Error fetching execution history for workflow', { error, workflowDefinitionId }, 'error', 'WorkflowResolver');
      return [];
    }
  }

  @property("WorkflowInstance", "status")
  async instanceStatus(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    const status = obj.status;

    // Numeric status from workflow-es MongoDB documents
    if (typeof status === 'number') {
      const numericMap: Record<number, string> = {
        [WorkflowESStatus.PENDING]: 'PENDING',
        [WorkflowESStatus.RUNNABLE]: 'RUNNING',
        [WorkflowESStatus.COMPLETE]: 'COMPLETED',
        [WorkflowESStatus.TERMINATED]: 'FAILED',
        [WorkflowESStatus.SUSPENDED]: 'PAUSED',
      };
      return numericMap[status] || 'PENDING';
    }

    // String status from LifecycleManager (lowercase) or already uppercase
    if (typeof status === 'string') {
      const normalized = status.toUpperCase();
      const validStatuses = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'PAUSED', 'CANCELLED'];
      if (validStatuses.includes(normalized)) {
        return normalized;
      }
      // Handle LifecycleManager's 'cleaning_up' → 'RUNNING'
      if (normalized === 'CLEANING_UP') {
        return 'RUNNING';
      }
    }

    return 'PENDING';
  }

  @property("WorkflowSchedule", "workflow")
  async workflowReferenceResolver(obj: any) {
    if (!obj) return null;
    const workflow = obj.workflow || obj.config?.workflow;
    if (!workflow) return null;
    if (typeof workflow === 'string') {
      const [nameSpaceName, version] = workflow.split('@');
      const [nameSpace, name] = (nameSpaceName || '').split('.');
      return {
        id: workflow,
        nameSpace: nameSpace || '',
        name: name || '',
        version: version || '1.0.0'
      };
    }
    if (workflow.id && workflow.id.includes('.')) {
      // If the ID is already in the format "namespace.name@version", return it as is
      // extract the namespace, name, and version from the ID
      const [nameSpaceName, version] = workflow.id.split('@');
      const [nameSpace, name] = (nameSpaceName || '').split('.');

      return {
        id: workflow.id,
        nameSpace: nameSpace || '',
        name: name || '',
        version: version || '1.0.0'
      };
    }
    // if the id is not in the format "namespace.name@version", we check if name, namespace, and version are provided and construct the id
    if (workflow.nameSpace && workflow.name && workflow.version) {
      return {
        id: `${workflow.nameSpace}.${workflow.name}@${workflow.version}`,
        nameSpace: workflow.nameSpace,
        name: workflow.name,
        version: workflow.version
      };
    }
    return workflow;
  }

  // YamlWorkflowDefinition property resolvers

  @property("YamlWorkflowDefinition", "validationErrors")
  async yamlValidationErrors(obj: any, _args: any, context: Reactory.Server.IReactoryContext) {
    // Only validate if the definition was successfully loaded and has steps
    if (!obj || obj.loadStatus !== 'SUCCESS' || !obj.steps || obj.steps.length === 0) {
      return null;
    }

    try {
      // Use the WorkflowRunner's shared registry so that module-registered
      // steps (discovered at startup) are recognised during validation — not
      // just the hardcoded core defaults.
      const stepRegistry = WorkflowRunner.getInstance({}, context).getStepRegistry();
      const executor = new YamlWorkflowExecutor(stepRegistry, context);

      const result = await executor.validateWorkflow({
        nameSpace: obj.nameSpace,
        name: obj.name,
        version: obj.version,
        description: obj.description,
        author: obj.author,
        tags: obj.tags,
        steps: obj.steps,
      });

      if (result.valid) {
        return [];
      }

      return result.errors.map((e: any) => ({
        field: e.stepId || e.path || null,
        message: e.message,
        code: e.code || null,
      }));
    } catch (error) {
      context.log(
        `Error validating YAML workflow ${obj.nameSpace}.${obj.name}`,
        { error },
        'error',
        'WorkflowResolver'
      );
      return [{
        field: null,
        message: `Validation failed: ${error instanceof Error ? error.message : String(error)}`,
        code: 'VALIDATION_EXCEPTION',
      }];
    }
  }
}

export default WorkflowResolver;
