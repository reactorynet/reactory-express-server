/**
 * Types for the workflow access decision service (`core.WorkflowAccessService`).
 *
 * The access block reuses the calendar feature's vocabulary (owner, client,
 * organisation, business unit, visibility, allowed users and teams). These
 * types live server-side until the contract is frozen and moved into the
 * published `@reactorynet/reactory-core` package.
 *
 * Identifiers are compared as strings. Callers may pass ObjectIds; the
 * evaluator normalises them with `String(...)`.
 */

/** Where a workflow definition comes from. `user` definitions always have an owner. */
export type WorkflowOrigin = 'module' | 'catalog' | 'user';

/**
 * What a principal wants to do to a workflow.
 *
 * - `view`: list it, read it and its source.
 * - `execute`: start it.
 * - `schedule`: create their own schedule for it.
 * - `edit`: change the definition.
 * - `manage`: change the access block, delete, publish.
 */
export type WorkflowPermission = 'view' | 'execute' | 'schedule' | 'edit' | 'manage';

export type WorkflowVisibility = 'private' | 'shared';

/**
 * The access block carried by a workflow definition.
 *
 * - `clients` is a hard boundary that nothing below it can override.
 * - `roles`, `organizations` and `businessUnits` are scope locks: every lock
 *   that is set must be satisfied by the same membership (decision D5).
 * - `users` and `teams` name people explicitly; any match grants
 *   `view`, `execute` and `schedule` regardless of the locks.
 *
 * An empty array counts as "not set".
 */
export interface IWorkflowAccess {
  /** User id of the owner. Absent means platform-owned. */
  ownerId?: string | null;
  /**
   * Reactory clients the workflow may be used in. Matched against the
   * caller's current client key or id. User workflows carry exactly one.
   */
  clients?: string[] | null;
  /**
   * When absent: `private` for an owned workflow, `shared` for a
   * platform-owned one.
   */
  visibility?: WorkflowVisibility | null;
  roles?: string[] | null;
  /** Organisation ids. */
  organizations?: string[] | null;
  /** Business unit ids. */
  businessUnits?: string[] | null;
  /** User ids. */
  users?: string[] | null;
  /** Team ids. Membership is read from `Team.members`. */
  teams?: string[] | null;
}

/** One enabled membership of the principal in the current client. */
export interface IWorkflowPrincipalMembership {
  clientId: string;
  /** Null for a client-level membership. */
  organizationId: string | null;
  /** Null for a client-level or organisation-level membership. */
  businessUnitId: string | null;
  roles: string[];
}

/**
 * A business unit the principal belongs to, with the unit's organisation.
 *
 * A user belongs to a unit when an enabled membership of the current client
 * names it, or when a non-deleted `BusinessUnit` lists the user in `members`
 * (the admin action that adds a user to a unit writes only that list).
 */
export interface IWorkflowPrincipalBusinessUnit {
  businessUnitId: string;
  /** Null when not known. */
  organizationId: string | null;
}

/**
 * Who is asking, resolved once per request from a Reactory context.
 *
 * `memberships` holds only the enabled memberships of the current client: a
 * disabled membership, or one in another client, confers nothing here.
 * Roles come only from `memberships`; `businessUnits` says where the user
 * belongs, not what they may do.
 */
export interface IWorkflowPrincipal {
  /** Null for an anonymous caller. */
  userId: string | null;
  /** The ReactoryClient `_id` of the current request. */
  clientId: string | null;
  /** The ReactoryClient `key` of the current request. */
  clientKey: string | null;
  memberships: IWorkflowPrincipalMembership[];
  /**
   * Business units the user belongs to: from enabled memberships of the
   * current client, and from `BusinessUnit.members` (which has no client).
   */
  businessUnits: IWorkflowPrincipalBusinessUnit[];
  /** Ids of non-deleted teams whose `members` contain the user. */
  teamIds: string[];
  /** Platform roles (`SYSADMIN`, `SYSTEM`) held on the user document. */
  platformRoles: string[];
}

/** A workflow definition, described by its access block. */
export interface IWorkflowAccessResource {
  kind: 'workflow';
  /** Optional, for messages and audit: `nameSpace.name@version`. */
  id?: string;
  /**
   * Where the definition came from. A `user` definition without an owner is
   * malformed and is never treated as platform-owned.
   */
  origin?: WorkflowOrigin | null;
  /** Absent: a platform workflow with no block (decision D8 applies). */
  access?: IWorkflowAccess | null;
}

/** A workflow schedule. Owned schedules are private to their owner. */
export interface IWorkflowScheduleAccessResource {
  kind: 'schedule';
  id?: string;
  /** User id of the owner. Absent for platform (file) schedules. */
  ownerId?: string | null;
  /** Client id or key. Absent for platform (file) schedules. */
  clientId?: string | null;
  /**
   * True when the schedule starts a user-owned workflow. Such a schedule is
   * out of reach while its client has not turned user-owned workflows on
   * (`workflow/definitions/userWorkflowsSwitch.ts`).
   */
  userOwnedWorkflow?: boolean;
}

/** A workflow instance (a run). */
export interface IWorkflowInstanceAccessResource {
  kind: 'instance';
  id?: string;
  /** User id of whoever started the run. */
  initiatorId?: string | null;
  /** Client id or key, from the instance's identity or tenant. */
  clientId?: string | null;
}

export type WorkflowAccessResource =
  | IWorkflowAccessResource
  | IWorkflowScheduleAccessResource
  | IWorkflowInstanceAccessResource;

/**
 * Decision D8: what a platform-owned workflow with no locks and no people
 * grants to an authenticated caller.
 *
 * - `legacy-open`: today's behaviour, any user may view and start it.
 * - `restricted`: only system and workflow administrators.
 */
export type WorkflowPlatformDefault = 'legacy-open' | 'restricted';

/** The rule that settled a decision. */
export type WorkflowAccessRule =
  /**
   * Before step 1: the resource is a user-owned workflow, or a schedule of
   * one, and its client has not turned user-owned workflows on.
   */
  | 'feature-disabled'
  /** Step 1: SYSADMIN or SYSTEM. */
  | 'platform-role'
  /** Step 2: the resource is bound to another client. */
  | 'client-boundary'
  /** Step 3: the caller owns the workflow or schedule. */
  | 'owner'
  /** Instances: the caller started the run. */
  | 'initiator'
  /** Step 4: ADMIN or WORKFLOW_ADMIN in the current client. */
  | 'workflow-admin'
  /** Instances: WORKFLOW_OPERATOR in the current client. */
  | 'workflow-operator'
  /** Step 5: the workflow is private. */
  | 'private'
  /** Step 6: `edit` and `manage` are never granted by sharing. */
  | 'owner-only-permission'
  /** Step 7: the caller is named in `users` or belongs to a team in `teams`. */
  | 'shared-people'
  /** Step 7: a membership satisfies the locks. */
  | 'shared-locks'
  /** Step 8: the platform default (decision D8). */
  | 'platform-default'
  /** Nothing granted access. */
  | 'no-grant';

export interface IWorkflowAccessDecision {
  allowed: boolean;
  rule: WorkflowAccessRule;
  /** For workflows, the row of the evaluation order that decided (1 to 8). */
  step?: number;
  /** Human-readable explanation; safe to log, carries no secrets. */
  reason: string;
}

/** What a lock rule may ask the evaluator, which has no database access. */
export interface IWorkflowLockContext {
  /**
   * The organisation of a business unit: from the principal's own units, else
   * from what the service resolved for the resource. Null when not known.
   */
  organizationOfBusinessUnit: (businessUnitId: string) => string | null;
}

/**
 * Decision D5: how the scope locks combine. Receives an access block with at
 * least one lock set and answers whether the principal satisfies it.
 */
export type WorkflowLockRule = (
  principal: IWorkflowPrincipal,
  access: IWorkflowAccess,
  context?: IWorkflowLockContext,
) => boolean;

export interface IWorkflowAccessPolicyOptions {
  /** Decision D8. Default `legacy-open`. */
  platformDefault?: WorkflowPlatformDefault;
  /** Decision D5. Default `allLocksAtOneScope`. */
  lockRule?: WorkflowLockRule;
  /**
   * Organisation of each business unit named by the resource that the
   * principal does not belong to, keyed by unit id (null: not found).
   * Resolved by the service; the policy never loads it.
   */
  businessUnitOrganizations?: Readonly<Record<string, string | null>>;
  /**
   * The per-client switch for user-owned workflows, keyed by the client key or
   * id a resource names (`true`: on). Resolved by the service; the policy never
   * loads it. A client that is absent counts as off, so a user-owned resource
   * is denied unless its client is listed here as on.
   */
  userWorkflowClients?: Readonly<Record<string, boolean>>;
}
