/**
 * The workflow access policy: pure functions, no database, no context.
 *
 * Before anything else, a user-owned workflow, or a schedule of one, is
 * denied to everyone while its client has not turned user-owned workflows on
 * (the feature switch, `workflow/definitions/userWorkflowsSwitch.ts`). The
 * service resolves the switch into `options.userWorkflowClients`; a client
 * missing from it counts as off.
 *
 * Workflows are evaluated in this order (the first row that applies decides):
 *
 *   1. Platform role SYSADMIN or SYSTEM: allow.
 *   2. `clients` is set and the caller's current client is not in it: deny.
 *      Nothing below can override this.
 *   3. Caller is the owner: allow everything.
 *   4. Caller holds WORKFLOW_ADMIN or ADMIN in this client: allow (D7).
 *   5. `visibility` is `private`: deny.
 *   6. Permission is `edit` or `manage`: deny (D6).
 *   7. `view`, `execute` or `schedule`: allow when the caller is in `users`
 *      or in a team listed in `teams`, or when at least one lock is set and
 *      the lock rule (D5) is satisfied.
 *   8. Platform-owned workflow with no locks and no people: the platform
 *      default (D8).
 *   Otherwise: deny.
 *
 * Schedules: platform role; client boundary; owner; ADMIN or WORKFLOW_ADMIN
 * of the current client. Otherwise deny.
 *
 * Instances: platform role; client boundary; initiator; ADMIN, WORKFLOW_ADMIN
 * or WORKFLOW_OPERATOR of the current client. Otherwise deny.
 *
 * "Holds a role in this client" means an enabled client-level membership of
 * the current client, which is what the resolvers' `@roles` gate checks.
 */
import { holdsClientRole, holdsRole } from './principal';
import type {
  IWorkflowAccess,
  IWorkflowAccessDecision,
  IWorkflowAccessPolicyOptions,
  IWorkflowAccessResource,
  IWorkflowInstanceAccessResource,
  IWorkflowLockContext,
  IWorkflowPrincipal,
  IWorkflowScheduleAccessResource,
  WorkflowAccessResource,
  WorkflowLockRule,
  WorkflowPermission,
  WorkflowPlatformDefault,
} from './types';

/** Roles that administer workflows in a client (step 4, decision D7). */
export const WORKFLOW_ADMIN_ROLES: readonly string[] = Object.freeze(['ADMIN', 'WORKFLOW_ADMIN']);

/** Roles that may additionally act on any instance of their client. */
export const WORKFLOW_OPERATOR_ROLES: readonly string[] = Object.freeze(['WORKFLOW_OPERATOR']);

/** Platform roles that are allowed everything (step 1). */
export const WORKFLOW_PLATFORM_ROLES: readonly string[] = Object.freeze(['SYSADMIN', 'SYSTEM']);

/** Permissions that sharing can never grant (step 6, decision D6). */
export const OWNER_ONLY_PERMISSIONS: readonly WorkflowPermission[] = Object.freeze(['edit', 'manage'] as WorkflowPermission[]);

/**
 * What `legacy-open` grants (step 8): today any user can see and start a
 * platform workflow. Creating schedules needs a workflow admin today, so the
 * legacy default does not grant `schedule`.
 */
export const LEGACY_OPEN_PERMISSIONS: readonly WorkflowPermission[] = Object.freeze(['view', 'execute'] as WorkflowPermission[]);

export const WORKFLOW_PLATFORM_DEFAULTS: readonly WorkflowPlatformDefault[] = Object.freeze(['legacy-open', 'restricted'] as WorkflowPlatformDefault[]);

export const DEFAULT_WORKFLOW_PLATFORM_DEFAULT: WorkflowPlatformDefault = 'legacy-open';

/** Environment variable that sets decision D8 for a server. */
export const WORKFLOW_PLATFORM_DEFAULT_ENV = 'REACTORY_WORKFLOW_PLATFORM_ACCESS';

// ── helpers ─────────────────────────────────────────────────────────────────

/** A list counts as set only when it has at least one entry. */
const listOf = (value: unknown): string[] => (Array.isArray(value)
  ? value.filter((entry) => entry !== null && entry !== undefined).map((entry) => String(entry))
  : []);

const isSet = (value: unknown): boolean => listOf(value).length > 0;

const allow = (rule: IWorkflowAccessDecision['rule'], reason: string, step?: number): IWorkflowAccessDecision =>
  (step === undefined ? { allowed: true, rule, reason } : { allowed: true, rule, reason, step });

const deny = (rule: IWorkflowAccessDecision['rule'], reason: string, step?: number): IWorkflowAccessDecision =>
  (step === undefined ? { allowed: false, rule, reason } : { allowed: false, rule, reason, step });

const nonEmptyId = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
};

/** Whether the principal holds one of the platform roles. */
export const isPlatformPrincipal = (principal: IWorkflowPrincipal): boolean =>
  principal.platformRoles.some((role) => WORKFLOW_PLATFORM_ROLES.includes(role));

/** Whether the principal holds one of `roles` at the client level of the current client. */
export const holdsAnyClientRole = (principal: IWorkflowPrincipal, roles: readonly string[]): boolean =>
  roles.some((role) => holdsClientRole(principal, role));

/**
 * Whether `client` (an id or a key) names the principal's current client.
 * Workflow blocks list client keys; instances carry the key as their tenant;
 * stored schedules carry the id. Both identify one client, so either matches.
 */
export const isCurrentClient = (principal: IWorkflowPrincipal, client: unknown): boolean => {
  const wanted = nonEmptyId(client);
  if (!wanted) return false;
  return wanted === principal.clientId || wanted === principal.clientKey;
};

/** Whether any of the scope locks (roles, organisations, business units) is set. */
export const hasAnyLock = (access: IWorkflowAccess | null | undefined): boolean =>
  !!access && (isSet(access.roles) || isSet(access.organizations) || isSet(access.businessUnits));

/** Whether the access block names any people (users or teams). */
export const hasAnyPeople = (access: IWorkflowAccess | null | undefined): boolean =>
  !!access && (isSet(access.users) || isSet(access.teams));

/** Whether the principal is named in `users` or belongs to a team in `teams`. */
export const matchesPeople = (principal: IWorkflowPrincipal, access: IWorkflowAccess): boolean => {
  if (!principal.userId) return false;
  if (listOf(access.users).includes(principal.userId)) return true;
  const teams = listOf(access.teams);
  return principal.teamIds.some((teamId) => teams.includes(teamId));
};

/** The organisation of a business unit the principal belongs to, if known. */
export const organizationOfPrincipalBusinessUnit = (
  principal: IWorkflowPrincipal,
  businessUnitId: string,
): string | null =>
  principal.businessUnits.find((unit) => unit.businessUnitId === businessUnitId)?.organizationId ?? null;

/** A scope the locks name: a business unit, an organisation, or the client (both null). */
interface ILockScope {
  organizationId: string | null;
  businessUnitId: string | null;
}

/** Whether the principal belongs to the scope (used when no role is locked). */
const isMemberOf = (principal: IWorkflowPrincipal, scope: ILockScope): boolean => {
  if (scope.businessUnitId) {
    return principal.businessUnits.some((unit) => unit.businessUnitId === scope.businessUnitId);
  }
  if (scope.organizationId) {
    return principal.memberships.some((membership) => membership.organizationId === scope.organizationId)
      || principal.businessUnits.some((unit) => unit.organizationId === scope.organizationId);
  }
  return false;
};

/**
 * Decision D5 (recommended rule): the locks name one scope, and every lock
 * that is set must hold there.
 *
 * The scopes the locks name:
 * - business units set: each listed unit, with its organisation; when
 *   organisations are set too, only units that belong to a listed
 *   organisation (a unit whose organisation is unknown does not qualify);
 * - else organisations set: each listed organisation;
 * - else (roles only): the client.
 *
 * With `roles` set, a listed role must be held at one of those scopes or
 * wider, which is `User.hasRole(clientId, role, organizationId,
 * businessUnitId)` on enabled memberships: roles only means client level; with
 * organisations, a listed organisation or the client (no membership in the
 * organisation needed); with business units, a listed unit, that unit's
 * organisation, or the client.
 *
 * Without `roles`, the principal must belong to one of those scopes: be in a
 * listed business unit (from a membership or `BusinessUnit.members`), or in a
 * listed organisation (a membership there, at any level, or a business unit of
 * it).
 *
 * Keep this the only place that knows how locks combine, so the rule can be
 * swapped (`IWorkflowAccessPolicyOptions.lockRule`).
 */
export const allLocksAtOneScope: WorkflowLockRule = (principal, access, context) => {
  const organizations = listOf(access.organizations);
  const businessUnits = listOf(access.businessUnits);
  const roles = listOf(access.roles);
  if (organizations.length === 0 && businessUnits.length === 0 && roles.length === 0) return false;

  const organizationOf = context?.organizationOfBusinessUnit
    ?? ((businessUnitId: string) => organizationOfPrincipalBusinessUnit(principal, businessUnitId));

  let scopes: ILockScope[];
  if (businessUnits.length > 0) {
    scopes = businessUnits
      .map((businessUnitId) => ({ businessUnitId, organizationId: organizationOf(businessUnitId) }))
      .filter((scope) => organizations.length === 0
        || (scope.organizationId !== null && organizations.includes(scope.organizationId)));
  } else if (organizations.length > 0) {
    scopes = organizations.map((organizationId) => ({ organizationId, businessUnitId: null }));
  } else {
    scopes = [{ organizationId: null, businessUnitId: null }];
  }

  if (roles.length > 0) {
    return scopes.some((scope) => roles.some((role) =>
      holdsRole(principal.memberships, role, scope.organizationId, scope.businessUnitId)));
  }
  return scopes.some((scope) => isMemberOf(principal, scope));
};

/**
 * Business unit ids whose organisation the lock rule needs and the principal
 * does not know: units named by a block that also locks roles or
 * organisations. The service resolves these before evaluating.
 */
export const businessUnitsNeedingOrganization = (
  principal: IWorkflowPrincipal,
  access: IWorkflowAccess | null | undefined,
): string[] => {
  if (!access) return [];
  const businessUnits = listOf(access.businessUnits);
  if (businessUnits.length === 0 || (!isSet(access.roles) && !isSet(access.organizations))) return [];
  return businessUnits.filter((businessUnitId) => !organizationOfPrincipalBusinessUnit(principal, businessUnitId));
};

/**
 * Parses a D8 setting. Accepts the two values case-insensitively; anything
 * else is `null`.
 */
export const parsePlatformDefault = (value: unknown): WorkflowPlatformDefault | null => {
  if (typeof value !== 'string') return null;
  const normalised = value.trim().toLowerCase();
  return (WORKFLOW_PLATFORM_DEFAULTS as readonly string[]).includes(normalised)
    ? normalised as WorkflowPlatformDefault
    : null;
};

export interface IResolvedPlatformDefault {
  value: WorkflowPlatformDefault;
  source: 'option' | 'environment' | 'default';
  /** Set when a configured value was not recognised. */
  warning?: string;
}

/**
 * Resolves decision D8: an explicit option first, then the environment
 * variable, then `legacy-open`.
 *
 * An unrecognised value fails closed to `restricted`: the only reason to set
 * it is to tighten access, so a typo must not leave workflows open.
 */
export const resolvePlatformDefault = (
  option?: unknown,
  env: Record<string, string | undefined> = process.env,
): IResolvedPlatformDefault => {
  if (option !== undefined && option !== null && option !== '') {
    const parsed = parsePlatformDefault(option);
    if (parsed) return { value: parsed, source: 'option' };
    return {
      value: 'restricted',
      source: 'option',
      warning: `Unrecognised workflow platform default "${String(option)}"; using "restricted". Expected one of: ${WORKFLOW_PLATFORM_DEFAULTS.join(', ')}.`,
    };
  }

  const raw = env?.[WORKFLOW_PLATFORM_DEFAULT_ENV];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = parsePlatformDefault(raw);
    if (parsed) return { value: parsed, source: 'environment' };
    return {
      value: 'restricted',
      source: 'environment',
      warning: `Unrecognised ${WORKFLOW_PLATFORM_DEFAULT_ENV}="${raw}"; using "restricted". Expected one of: ${WORKFLOW_PLATFORM_DEFAULTS.join(', ')}.`,
    };
  }

  return { value: DEFAULT_WORKFLOW_PLATFORM_DEFAULT, source: 'default' };
};

// ── evaluators ──────────────────────────────────────────────────────────────

/** Evaluates a workflow access block (section 3.2). */
export const evaluateWorkflowAccess = (
  principal: IWorkflowPrincipal,
  permission: WorkflowPermission,
  resource: IWorkflowAccessResource,
  options: IWorkflowAccessPolicyOptions = {},
): IWorkflowAccessDecision => {
  const access: IWorkflowAccess = resource.access ?? {};
  const ownerId = nonEmptyId(access.ownerId);
  const platformOwned = !ownerId && resource.origin !== 'user';
  const visibility = access.visibility ?? (ownerId ? 'private' : 'shared');

  // 1. Platform roles.
  if (isPlatformPrincipal(principal)) {
    return allow('platform-role', 'The caller holds a platform role', 1);
  }

  // 2. Client boundary.
  const clients = listOf(access.clients);
  if (clients.length > 0 && !clients.some((client) => isCurrentClient(principal, client))) {
    return deny('client-boundary', 'The workflow is not available in the current client', 2);
  }

  // 3. Owner.
  if (ownerId && principal.userId === ownerId) {
    return allow('owner', 'The caller owns the workflow', 3);
  }

  // 4. Workflow administrators of this client.
  if (holdsAnyClientRole(principal, WORKFLOW_ADMIN_ROLES)) {
    return allow('workflow-admin', 'The caller administers workflows in this client', 4);
  }

  // 5. Private.
  if (visibility === 'private') {
    return deny('private', 'The workflow is private to its owner', 5);
  }

  // 6. Sharing never grants edit or manage.
  if (OWNER_ONLY_PERMISSIONS.includes(permission)) {
    return deny('owner-only-permission', `Sharing does not grant "${permission}"`, 6);
  }

  // 7. People, then locks.
  if (matchesPeople(principal, access)) {
    return allow('shared-people', 'The workflow is shared with the caller or one of their teams', 7);
  }
  const locked = hasAnyLock(access);
  if (locked) {
    const lockRule = options.lockRule ?? allLocksAtOneScope;
    const resolved = options.businessUnitOrganizations ?? {};
    const lockContext: IWorkflowLockContext = {
      organizationOfBusinessUnit: (businessUnitId: string) =>
        organizationOfPrincipalBusinessUnit(principal, businessUnitId) ?? resolved[businessUnitId] ?? null,
    };
    if (lockRule(principal, access, lockContext)) {
      return allow('shared-locks', 'The caller satisfies the workflow locks', 7);
    }
  }

  // 8. Platform default.
  if (platformOwned && !locked && !hasAnyPeople(access)) {
    const platformDefault = options.platformDefault ?? DEFAULT_WORKFLOW_PLATFORM_DEFAULT;
    if (platformDefault === 'legacy-open') {
      if (!principal.userId) {
        return deny('platform-default', 'Platform workflows are open to signed-in users only', 8);
      }
      if (LEGACY_OPEN_PERMISSIONS.includes(permission)) {
        return allow('platform-default', 'Platform workflows without restrictions are open (legacy-open)', 8);
      }
      return deny('platform-default', `The legacy default does not grant "${permission}"`, 8);
    }
    return deny('platform-default', 'Platform workflows without restrictions are limited to administrators (restricted)', 8);
  }

  return deny('no-grant', locked
    ? 'The caller does not satisfy the workflow locks'
    : 'The workflow is not shared with the caller');
};

/** Evaluates a schedule: owner, or workflow administrator of the same client. */
export const evaluateScheduleAccess = (
  principal: IWorkflowPrincipal,
  _permission: WorkflowPermission,
  resource: IWorkflowScheduleAccessResource,
): IWorkflowAccessDecision => {
  if (isPlatformPrincipal(principal)) {
    return allow('platform-role', 'The caller holds a platform role');
  }

  const clientId = nonEmptyId(resource.clientId);
  if (clientId && !isCurrentClient(principal, clientId)) {
    return deny('client-boundary', 'The schedule belongs to another client');
  }

  const ownerId = nonEmptyId(resource.ownerId);
  if (ownerId && principal.userId === ownerId) {
    return allow('owner', 'The caller owns the schedule');
  }

  if (holdsAnyClientRole(principal, WORKFLOW_ADMIN_ROLES)) {
    return allow('workflow-admin', 'The caller administers workflows in this client');
  }

  return deny('no-grant', 'Schedules are private to their owner');
};

/** Evaluates an instance: initiator, or workflow administrator or operator of the same client. */
export const evaluateInstanceAccess = (
  principal: IWorkflowPrincipal,
  _permission: WorkflowPermission,
  resource: IWorkflowInstanceAccessResource,
): IWorkflowAccessDecision => {
  if (isPlatformPrincipal(principal)) {
    return allow('platform-role', 'The caller holds a platform role');
  }

  const clientId = nonEmptyId(resource.clientId);
  if (clientId && !isCurrentClient(principal, clientId)) {
    return deny('client-boundary', 'The run belongs to another client');
  }

  const initiatorId = nonEmptyId(resource.initiatorId);
  if (initiatorId && principal.userId === initiatorId) {
    return allow('initiator', 'The caller started the run');
  }

  if (holdsAnyClientRole(principal, WORKFLOW_ADMIN_ROLES)) {
    return allow('workflow-admin', 'The caller administers workflows in this client');
  }

  if (holdsAnyClientRole(principal, WORKFLOW_OPERATOR_ROLES)) {
    return allow('workflow-operator', 'The caller operates workflows in this client');
  }

  return deny('no-grant', 'Runs are visible to their initiator and to workflow administrators and operators');
};

/**
 * The clients whose switch decides whether `resource` may be reached at all,
 * or null when the switch does not apply: a user-owned workflow (it has an
 * owner, or its origin is `user`) names its clients in `access.clients`; a
 * schedule of a user-owned workflow names its own client. Runs and platform
 * workflows are not covered.
 */
export const userWorkflowClientsOf = (resource: WorkflowAccessResource | null | undefined): string[] | null => {
  if (!resource) return null;
  if (resource.kind === 'workflow') {
    const owned = !!nonEmptyId(resource.access?.ownerId) || resource.origin === 'user';
    return owned ? listOf(resource.access?.clients) : null;
  }
  if (resource.kind === 'schedule' && resource.userOwnedWorkflow === true) {
    const clientId = nonEmptyId(resource.clientId);
    return clientId ? [clientId] : [];
  }
  return null;
};

/**
 * The feature switch: a denial when `resource` is user-owned and any of its
 * clients has not turned user-owned workflows on, otherwise null.
 */
export const evaluateUserWorkflowSwitch = (
  resource: WorkflowAccessResource,
  options: IWorkflowAccessPolicyOptions = {},
): IWorkflowAccessDecision | null => {
  const clients = userWorkflowClientsOf(resource);
  if (clients === null) return null;
  const enabled = options.userWorkflowClients ?? {};
  if (clients.length > 0 && clients.every((client) => enabled[client] === true)) return null;
  return deny('feature-disabled', 'User-owned workflows are not enabled for this client');
};

/** Evaluates any supported resource. */
export const evaluateAccess = (
  principal: IWorkflowPrincipal,
  permission: WorkflowPermission,
  resource: WorkflowAccessResource,
  options: IWorkflowAccessPolicyOptions = {},
): IWorkflowAccessDecision => {
  const switchedOff = resource ? evaluateUserWorkflowSwitch(resource, options) : null;
  if (switchedOff) return switchedOff;
  switch (resource?.kind) {
    case 'workflow':
      return evaluateWorkflowAccess(principal, permission, resource, options);
    case 'schedule':
      return evaluateScheduleAccess(principal, permission, resource);
    case 'instance':
      return evaluateInstanceAccess(principal, permission, resource);
    default:
      return deny('no-grant', `Unknown resource kind "${String((resource as { kind?: unknown })?.kind)}"`);
  }
};
