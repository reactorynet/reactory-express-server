/**
 * Access to the workflow definitions held in the runner's registry.
 *
 * `ReactoryWorkflowService` asks `core.WorkflowAccessService` before it lists,
 * reads or starts a registered workflow. This file describes a registry entry
 * as the resource that service evaluates. It loads nothing from the database.
 *
 * A platform-owned workflow has no owner, and its origin is `module`
 * (declared by a module) or `catalog` (found in the catalog, saved by the
 * designer, or registered by a tool). A user-owned workflow (origin `user`)
 * was loaded by the runner from the definition store (WP-31); its access
 * description comes from the fields the runner put on its registry entry:
 * the owner, its single client as the hard boundary, private or shared, and
 * the locks and people it is shared with. Nothing in its YAML adds to that,
 * and the platform default never applies to it.
 *
 * A platform workflow's role lock is the union of:
 * - the registration's `roles`;
 * - the YAML's `metadata.security.roles`;
 * - the shipped lock for privileged platform workflows (`shippedWorkflowRoles`):
 *   the deployment, cluster sync, archive and purge workflows in `core`, and
 *   every workflow in the `reactory-dev` namespace, in any version. Copies of
 *   those left in the catalog by earlier releases carry no roles of their own,
 *   so the lock cannot depend on the file alone.
 *
 * With no roles at all, the platform default applies (decision D8, legacy-open
 * unless `REACTORY_WORKFLOW_PLATFORM_ACCESS` says otherwise).
 *
 * Catalog discovery registers a YAML file without parsing it; the definition is
 * parsed on first start. Until then its roles are read from the file here (as
 * plain YAML: the roles are part of the document whether or not it would run).
 * If the file cannot be read or is not a YAML mapping, the roles are unknown
 * and the workflow is limited to workflow administrators (`visibility:
 * private` on a platform workflow): it is never treated as unrestricted for
 * lack of a parse.
 *
 * When the dev workflows are turned off (`REACTORY_DEV_WORKFLOWS`), every
 * workflow in the `reactory-dev` namespace is hidden: the service answers as
 * if it were not registered, for every caller. So is a user-owned version
 * that was disabled or deleted after the runner registered it.
 */
import { readFileSync, statSync } from 'fs';
import yaml from 'js-yaml';
import { yamlSecurityRoles } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlToWorkflow';
import { compareDefinitionVersions } from '@reactory/server-modules/reactory-core/workflow/definitions/versions';
import { devWorkflowsEnabled, isDevWorkflowNameSpace } from '@reactory/server-modules/reactory-core/workflows/dev/devWorkflowsFlag';
import type { IWorkflowAccess, IWorkflowAccessResource, WorkflowOrigin } from '@reactory/server-modules/reactory-core/workflow/access/types';
import {
  isRetiredWorkflowEntry,
  isUserOwnedWorkflowEntry,
  looksUserOwnedWorkflowEntry,
  type IUserOwnedWorkflowFields,
} from '@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowEntry';
import {
  SHARED_RUN_START_FIELD,
  yamlMarksSharedRunStart,
} from '@reactory/server-modules/reactory-core/workflow/YamlFlow/policy/SharedRunStartPolicy';

/** The fields of a registry entry that access depends on. */
export interface IRegisteredWorkflowEntry extends IUserOwnedWorkflowFields {
  nameSpace: string;
  name: string;
  version: string;
  category?: string;
  workflowType?: string;
  location?: string;
  props?: any;
  roles?: unknown;
  component?: any;
  /** Operator's mark on a platform registration; see `startableFromSharedRuns`. */
  startFromSharedRuns?: unknown;
}

/**
 * Roles that may see and start the privileged platform workflows.
 *
 * ADMIN and WORKFLOW_ADMIN of the client are allowed by the access service in
 * any case (decision D7); they are listed so the lock reads as intended. SYSTEM
 * keeps the system identity working: the seeded system user holds SYSTEM as a
 * client-level membership role, which a role lock honours, and the access
 * service treats SYSTEM or SYSADMIN on the user record as a platform role.
 * The list equals `WORKFLOW_ARCHIVE_ROLES`, the guard on the archive method
 * these workflows reach (a test keeps them equal).
 */
export const PRIVILEGED_WORKFLOW_ROLES: readonly string[] = Object.freeze(['ADMIN', 'WORKFLOW_ADMIN', 'SYSADMIN', 'SYSTEM']);

/**
 * Roles that may see and start the `reactory-dev` workflows: the privileged
 * roles plus DEVELOPER, the role the agent tool that runs them
 * (`executeYamlWorkflow`) is declared for.
 */
export const DEV_WORKFLOW_ROLES: readonly string[] = Object.freeze([...PRIVILEGED_WORKFLOW_ROLES, 'DEVELOPER']);

/** Privileged platform workflows in `core`, by `nameSpace.name` (every version). */
export const PRIVILEGED_PLATFORM_WORKFLOWS: readonly string[] = Object.freeze([
  'core.DeployServer',
  'core.DeployClient',
  'core.SyncClusterData',
  'core.VerifyDeployment',
  'core.ArchiveWorkflowRuns',
  'core.PurgeWorkflowArchives',
]);

const MODULE_CATEGORY = 'workflow';

/** `nameSpace.name@version`. */
export const registeredWorkflowId = (workflow: Pick<IRegisteredWorkflowEntry, 'nameSpace' | 'name' | 'version'>): string =>
  `${workflow.nameSpace}.${workflow.name}@${workflow.version}`;

/**
 * `user` for a definition the runner loaded from the definition store,
 * `module` for a module-declared workflow, `catalog` for everything else.
 */
export const workflowOriginOf = (workflow: Pick<IRegisteredWorkflowEntry, 'category' | 'origin'>): WorkflowOrigin => {
  if (isUserOwnedWorkflowEntry(workflow as any)) return 'user';
  return workflow?.category === MODULE_CATEGORY ? 'module' : 'catalog';
};

/** The roles every version of a privileged shipped workflow carries at least. */
export const shippedWorkflowRoles = (nameSpace: string, name: string): readonly string[] => {
  if (isDevWorkflowNameSpace(nameSpace)) return DEV_WORKFLOW_ROLES;
  if (PRIVILEGED_PLATFORM_WORKFLOWS.includes(`${nameSpace}.${name}`)) return PRIVILEGED_WORKFLOW_ROLES;
  return [];
};

const roleList = (value: unknown): string[] => (Array.isArray(value)
  ? value
    .filter((role): role is string => typeof role === 'string')
    .map((role) => role.trim())
    .filter((role) => role.length > 0)
  : []);

/** Whether the entry holds a parsed YAML definition, as the runner decides it. */
const hasParsedDefinition = (workflow: IRegisteredWorkflowEntry): boolean =>
  !!workflow.props && typeof workflow.props === 'object' && !!workflow.props.steps;

/** What a platform YAML file says in `metadata.security`, as far as this service reads it. */
export interface IWorkflowFileSecurity {
  roles: string[];
  /** `metadata.security.startFromSharedRuns === true`. */
  startFromSharedRuns: boolean;
}

interface ICachedFileSecurity {
  mtimeMs: number;
  size: number;
  /** Null when the file could not be parsed. */
  security: IWorkflowFileSecurity | null;
}

const fileSecurityCache = new Map<string, ICachedFileSecurity>();

/** Forgets what was read from files. For tests. */
export const clearWorkflowFileRolesCache = (): void => {
  fileSecurityCache.clear();
};

/**
 * The `metadata.security` of a YAML file: its roles and whether it is marked
 * to be started from shared runs. Null when the file cannot be read or does
 * not hold a YAML mapping. Cached per file until its size or modification
 * time changes.
 */
export const readWorkflowFileSecurity = (location: string): IWorkflowFileSecurity | null => {
  let mtimeMs: number;
  let size: number;
  try {
    const stat = statSync(location);
    if (!stat.isFile()) return null;
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    return null;
  }

  const cached = fileSecurityCache.get(location);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.security;

  let security: IWorkflowFileSecurity | null = null;
  try {
    const document = yaml.load(readFileSync(location, 'utf8'));
    security = document && typeof document === 'object' && !Array.isArray(document)
      ? { roles: yamlSecurityRoles(document as any), startFromSharedRuns: yamlMarksSharedRunStart(document) }
      : null;
  } catch {
    security = null;
  }
  fileSecurityCache.set(location, { mtimeMs, size, security });
  return security;
};

/**
 * The `metadata.security.roles` of a YAML file. Null when the file cannot be
 * read or does not hold a YAML mapping.
 */
export const readWorkflowFileRoles = (location: string): string[] | null =>
  readWorkflowFileSecurity(location)?.roles ?? null;

export interface IRegisteredWorkflowSecurity {
  /** False when the YAML could not be read: the roles are unknown. */
  known: boolean;
  roles: string[];
}

/** The role lock of a registry entry. */
export const registeredWorkflowSecurity = (workflow: IRegisteredWorkflowEntry): IRegisteredWorkflowSecurity => {
  // A user-owned entry is described by its access block alone.
  if (isUserOwnedWorkflowEntry(workflow as any)) {
    return { known: true, roles: roleList(workflow.access?.roles) };
  }
  const roles = new Set<string>([
    ...roleList(workflow.roles),
    ...shippedWorkflowRoles(workflow.nameSpace, workflow.name),
  ]);

  if (workflow.workflowType === 'YAML') {
    if (hasParsedDefinition(workflow)) {
      yamlSecurityRoles(workflow.props).forEach((role) => roles.add(role));
    } else {
      const fileRoles = workflow.location ? readWorkflowFileRoles(workflow.location) : null;
      if (fileRoles === null) return { known: false, roles: Array.from(roles) };
      fileRoles.forEach((role) => roles.add(role));
    }
  }

  return { known: true, roles: Array.from(roles) };
};

/**
 * Whether a shared run may start this entry as a platform workflow: an
 * operator marked it with `startFromSharedRuns: true` on its code
 * registration, or with `metadata.security.startFromSharedRuns: true` in its
 * YAML (the parsed definition the entry holds, else its file). False for
 * anything that is, or looks, user-owned, whatever it carries; false for a
 * hidden entry, a value other than `true`, and a file that cannot be read.
 * See `workflow/YamlFlow/policy/SharedRunStartPolicy.ts`.
 */
export const startableFromSharedRuns = (workflow: IRegisteredWorkflowEntry | null | undefined): boolean => {
  if (!workflow || typeof workflow !== 'object') return false;
  if (looksUserOwnedWorkflowEntry(workflow as any) || isHiddenWorkflow(workflow)) return false;
  if ((workflow as unknown as Record<string, unknown>)[SHARED_RUN_START_FIELD] === true) return true;
  if (workflow.workflowType !== 'YAML') return false;
  if (hasParsedDefinition(workflow)) return yamlMarksSharedRunStart(workflow.props);
  const file = workflow.location ? readWorkflowFileSecurity(workflow.location) : null;
  return file?.startFromSharedRuns === true;
};

/**
 * A client key that no client has. Stands in for the client of a user-owned
 * entry that names none, so the client boundary refuses everyone rather than
 * disappearing.
 */
const NO_CLIENT = '\u0000no-client';

const idList = (value: unknown): string[] => (Array.isArray(value)
  ? value
    .filter((item) => item !== undefined && item !== null)
    .map((item) => String(item).trim())
    .filter((item) => item.length > 0)
  : []);

/**
 * The access block of a user-owned entry: the owner and client come from the
 * entry's own fields (which the runner set from the stored document's owner
 * and client), the visibility, locks and people from its `access` field.
 * Anything else the stored block says, such as another owner or more
 * clients, is ignored.
 */
export const userWorkflowAccess = (workflow: IRegisteredWorkflowEntry): IWorkflowAccess => {
  const stored: Partial<IWorkflowAccess> = workflow.access && typeof workflow.access === 'object' ? workflow.access : {};
  const client = [workflow.clientKey, workflow.clientId]
    .map((value) => (value === undefined || value === null ? '' : String(value).trim()))
    .find((value) => value.length > 0);
  return {
    ownerId: workflow.ownerId ? String(workflow.ownerId) : null,
    clients: [client || NO_CLIENT],
    visibility: stored.visibility === 'shared' ? 'shared' : 'private',
    roles: roleList(stored.roles),
    organizations: idList(stored.organizations),
    businessUnits: idList(stored.businessUnits),
    users: idList(stored.users),
    teams: idList(stored.teams),
  };
};

/**
 * The resource `core.WorkflowAccessService` evaluates for a registry entry.
 *
 * - User-owned: the entry's access block (`userWorkflowAccess`).
 * - Roles unknown: limited to workflow administrators.
 * - Roles set: a role lock.
 * - No roles: no access block, so the platform default applies.
 */
export const workflowAccessResource = (workflow: IRegisteredWorkflowEntry): IWorkflowAccessResource => {
  const id = registeredWorkflowId(workflow);
  const origin = workflowOriginOf(workflow);
  if (origin === 'user') {
    return { kind: 'workflow', id, origin, access: userWorkflowAccess(workflow) };
  }
  const security = registeredWorkflowSecurity(workflow);
  if (!security.known) {
    return { kind: 'workflow', id, origin, access: { visibility: 'private' } };
  }
  if (security.roles.length === 0) {
    return { kind: 'workflow', id, origin, access: null };
  }
  return { kind: 'workflow', id, origin, access: { visibility: 'shared', roles: security.roles } };
};

/**
 * The resource for a start whose target is not in the registry. Nothing is
 * known about it, so only workflow administrators may go ahead (the runner
 * then fails it as it does today).
 */
export const unregisteredWorkflowResource = (workflowId: string): IWorkflowAccessResource => ({
  kind: 'workflow',
  id: workflowId,
  origin: 'catalog',
  access: { visibility: 'private' },
});

/**
 * Whether the entry is hidden from every caller: a dev workflow while they are
 * turned off, or a user-owned version that was disabled or deleted.
 */
export const isHiddenWorkflow = (
  workflow: (Pick<IRegisteredWorkflowEntry, 'nameSpace'> & Partial<IRegisteredWorkflowEntry>) | null | undefined,
): boolean => {
  if (!workflow) return false;
  if (isRetiredWorkflowEntry(workflow)) return true;
  return isDevWorkflowNameSpace(workflow.nameSpace) && !devWorkflowsEnabled();
};

/**
 * Whether a start of `workflowId` means this entry, as `WorkflowRunner.startWorkflow`
 * matches: by `nameSpace.name@version`, or by bare `name`. A user-owned entry
 * is matched by its full id only, so a bare name never reaches a user's
 * workflow (two users may pick the same name, and a platform workflow may
 * share it).
 */
export const matchesStartId = (workflow: IRegisteredWorkflowEntry | null | undefined, workflowId: string): boolean => {
  if (!workflow) return false;
  if (registeredWorkflowId(workflow) === workflowId) return true;
  return workflow.name === workflowId && !looksUserOwnedWorkflowEntry(workflow as any);
};

/**
 * The registry entry `WorkflowRunner.startWorkflow` will start for `workflowId`:
 * the first that `matchesStartId`, as the runner matches. Failing that, a
 * code workflow whose class id equals it, which the engine starts by that id.
 */
export const findStartTarget = <T extends IRegisteredWorkflowEntry>(workflows: T[], workflowId: string): T | undefined => {
  const list = Array.isArray(workflows) ? workflows : [];
  return list.find((workflow) => matchesStartId(workflow, workflowId))
    ?? list.find((workflow) => !!workflow?.component && workflow.component.id === workflowId);
};

/**
 * The entry for `nameSpace.name`: the exact version when one is given,
 * otherwise the newest, as `WorkflowRunner.getWorkflowByName` picks it.
 * A retired (disabled or deleted) user-owned version is never picked, so a
 * lookup by name falls back to the newest version still published.
 */
export const selectWorkflowByName = <T extends IRegisteredWorkflowEntry>(
  workflows: T[],
  nameSpace: string,
  name: string,
  version?: string,
): T | undefined => {
  const matches = (Array.isArray(workflows) ? workflows : [])
    .filter((workflow) => workflow.nameSpace === nameSpace && workflow.name === name && !isRetiredWorkflowEntry(workflow as any));
  if (matches.length === 0) return undefined;
  if (version) return matches.find((workflow) => workflow.version === version);
  return matches.reduce((newest, candidate) =>
    (compareDefinitionVersions(candidate.version, newest.version) > 0 ? candidate : newest));
};

/**
 * The error a start of an unknown workflow ends with (the engine's message).
 * A start the caller may not see answers the same, so it does not reveal that
 * the workflow exists.
 */
export const workflowNotRegisteredError = (workflowId: string, version: string): Error =>
  new Error(`Workflow not registered: id="${workflowId}" version="${version}"`);
