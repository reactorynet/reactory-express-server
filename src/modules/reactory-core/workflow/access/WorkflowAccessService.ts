/**
 * WorkflowAccessService: the single decision point for "may this principal do
 * this to this workflow, schedule or instance".
 *
 * Registered as `core.WorkflowAccessService@1.0.0`. It does not load resources:
 * callers pass a description of the resource (`WorkflowAccessResource`) built
 * from what they already loaded. Resolver `@roles` gates stay in place as a
 * coarse first check; this service decides at resource level.
 *
 * The evaluation order is in `policy.ts`. Two decisions are configurable:
 *
 * - D8, the default for platform workflows with no locks and no people:
 *   `props.platformDefault`, else the `REACTORY_WORKFLOW_PLATFORM_ACCESS`
 *   environment variable, else `legacy-open`. Values: `legacy-open`,
 *   `restricted`. An unrecognised value means `restricted`.
 * - D5, how the locks combine: `props.lockRule`, else
 *   `allLocksOnOneMembership`.
 *
 * Typical use:
 *
 *   const access = context.getService<WorkflowAccessService>('core.WorkflowAccessService@1.0.0');
 *   await access.assert('execute', { kind: 'workflow', id, origin, access: block });
 *   const visible = await access.filter('view', workflows, (w) => ({ kind: 'workflow', ... }));
 */
import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { evaluateAccess, resolvePlatformDefault, type IResolvedPlatformDefault } from './policy';
import { resolveWorkflowPrincipal, type WorkflowTeamLookup } from './principal';
import type {
  IWorkflowAccessDecision,
  IWorkflowAccessPolicyOptions,
  IWorkflowPrincipal,
  WorkflowAccessResource,
  WorkflowLockRule,
  WorkflowPermission,
  WorkflowPlatformDefault,
} from './types';

export const WORKFLOW_ACCESS_SERVICE_ID = 'core.WorkflowAccessService@1.0.0';

export interface IWorkflowAccessServiceProps extends Partial<Reactory.Service.IReactoryServiceProps> {
  /** Decision D8. Overrides the environment variable. */
  platformDefault?: WorkflowPlatformDefault | string;
  /** Decision D5. Overrides `allLocksOnOneMembership`. */
  lockRule?: WorkflowLockRule;
  /** Replaces the `Team.members` query. */
  findTeamIds?: WorkflowTeamLookup;
}

@service({
  id: WORKFLOW_ACCESS_SERVICE_ID,
  nameSpace: 'core',
  name: 'WorkflowAccessService',
  version: '1.0.0',
  description:
    'Resource-level access decisions for workflows, schedules and instances: can, assert and filter. Loads no resources.',
  serviceType: 'workflow',
  secondaryTypes: ['security'],
  lifeCycle: 'instance',
})
export class WorkflowAccessService {
  name: string;
  nameSpace: string;
  version: string;

  private context: Reactory.Server.IReactoryContext;

  private readonly props: IWorkflowAccessServiceProps;

  private readonly platformDefaultSetting: IResolvedPlatformDefault;

  /** The principal for the current context, resolved once. */
  private principalPromise: Promise<IWorkflowPrincipal> | null = null;

  constructor(props: IWorkflowAccessServiceProps, context: Reactory.Server.IReactoryContext) {
    this.props = props || {};
    this.context = context;
    this.platformDefaultSetting = resolvePlatformDefault(this.props.platformDefault);
    if (this.platformDefaultSetting.warning) {
      this.log('warn', this.platformDefaultSetting.warning);
    }
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
    try {
      this.context?.log?.(`[WorkflowAccess] ${message}`, meta || {}, level, WORKFLOW_ACCESS_SERVICE_ID);
    } catch {
      /* logging must never break an access check */
    }
  }

  /** Decision D8 in force for this service instance. */
  get platformDefault(): WorkflowPlatformDefault {
    return this.platformDefaultSetting.value;
  }

  private get policyOptions(): IWorkflowAccessPolicyOptions {
    return {
      platformDefault: this.platformDefaultSetting.value,
      lockRule: this.props.lockRule,
    };
  }

  /** The principal of the current execution context, resolved once per context. */
  getPrincipal(): Promise<IWorkflowPrincipal> {
    if (!this.principalPromise) {
      this.principalPromise = resolveWorkflowPrincipal(this.context, { findTeamIds: this.props.findTeamIds })
        .catch((error) => {
          this.principalPromise = null;
          throw error;
        });
    }
    return this.principalPromise;
  }

  /** The decision for a principal that is already resolved. Synchronous and pure. */
  decide(
    permission: WorkflowPermission,
    resource: WorkflowAccessResource,
    principal: IWorkflowPrincipal,
  ): IWorkflowAccessDecision {
    return evaluateAccess(principal, permission, resource, this.policyOptions);
  }

  /** The decision, with the rule that settled it. */
  async explain(
    permission: WorkflowPermission,
    resource: WorkflowAccessResource,
    principal?: IWorkflowPrincipal,
  ): Promise<IWorkflowAccessDecision> {
    return this.decide(permission, resource, principal ?? await this.getPrincipal());
  }

  /** Whether the principal (default: the current context's) may do `permission` to `resource`. */
  async can(
    permission: WorkflowPermission,
    resource: WorkflowAccessResource,
    principal?: IWorkflowPrincipal,
  ): Promise<boolean> {
    return (await this.explain(permission, resource, principal)).allowed;
  }

  /**
   * Throws `InsufficientPermissions` unless the principal may do `permission`
   * to `resource`. Returns the allowing decision.
   */
  async assert(
    permission: WorkflowPermission,
    resource: WorkflowAccessResource,
    principal?: IWorkflowPrincipal,
  ): Promise<IWorkflowAccessDecision> {
    const resolved = principal ?? await this.getPrincipal();
    const decision = this.decide(permission, resource, resolved);
    if (decision.allowed) return decision;

    const resourceId = resource?.id ? ` ${resource.id}` : '';
    this.log('debug', `Denied ${permission} on ${resource?.kind}${resourceId}: ${decision.rule}`, {
      userId: resolved.userId,
      clientId: resolved.clientId,
    });
    throw new InsufficientPermissions(
      `Access denied: ${permission} on ${resource?.kind}${resourceId}. ${decision.reason}`,
      {
        permission,
        resourceKind: resource?.kind,
        resourceId: resource?.id,
        rule: decision.rule,
        step: decision.step,
      },
    );
  }

  /**
   * Keeps the items the principal may do `permission` to. Without `toResource`
   * the items must themselves be resources. The principal is resolved once.
   */
  async filter<T>(
    permission: WorkflowPermission,
    items: T[],
    toResource?: (item: T) => WorkflowAccessResource,
    principal?: IWorkflowPrincipal,
  ): Promise<T[]> {
    if (!Array.isArray(items) || items.length === 0) return [];
    const resolved = principal ?? await this.getPrincipal();
    const describe = toResource ?? ((item: T) => item as unknown as WorkflowAccessResource);
    return items.filter((item) => this.decide(permission, describe(item), resolved).allowed);
  }

  // ── Service lifecycle ─────────────────────────────────────────────────────

  async onStartup(): Promise<boolean> {
    this.log('info', `Platform workflows without restrictions: ${this.platformDefault} (${this.platformDefaultSetting.source})`);
    return true;
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    if (context !== this.context) this.principalPromise = null;
    this.context = context;
    return true;
  }
}

export default WorkflowAccessService;
