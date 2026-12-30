import Reactory from '@reactorynet/reactory-core';

/**
 * @module reactory-core/roles
 *
 * Backend role catalogue.
 *
 * Roles in Reactory are provided by the modules that are activated on the
 * server: a module declares the roles it uses for access control on
 * {@link Reactory.Server.IReactoryModule.roles}. The catalogue is the single
 * source of truth for "which roles does this backend actually provide", and it
 * is what the application administration UI uses to decide whether an
 * application's `applicationRoles` are valid.
 *
 * The catalogue is derived at request time from `context.modules`, so it always
 * reflects the modules that are actually loaded rather than a hand-maintained
 * list that can drift.
 *
 * Some roles are named by an administrator in data instead, such as one that limits an AI
 * provider. A module that keeps such roles registers a source ({@link registerRoleSource}),
 * and {@link resolveRoleCatalogue} adds what it reports.
 *
 * Two role sets are provided by the platform itself and are therefore always
 * available regardless of which modules are loaded:
 *
 * - **platform roles** — the core Reactory roles (`ANON`, `USER`, `ADMIN`,
 *   `DEVELOPER`). Every application must expose at least `ANON` and `USER`.
 * - **system roles** — internal elevation roles (`SYSTEM`) used by service
 *   accounts and background work. They are provided by the backend and are
 *   therefore valid, but they are not meant to be exposed as application roles;
 *   the UI flags them separately.
 */

/**
 * The roles the platform provides regardless of which modules are activated.
 * Mirrors {@link Reactory.REACTORY_CORE_ROLES}.
 */
export const REACTORY_PLATFORM_ROLES: string[] = ['ANON', 'USER', 'ADMIN', 'DEVELOPER'];

/**
 * Internal elevation roles that the backend provides but that should not be
 * exposed as application roles.
 */
export const REACTORY_SYSTEM_ROLES: string[] = ['SYSTEM'];

/**
 * A module role group in the catalogue. One group per module that provides at
 * least one role of its own (i.e. beyond the platform baseline).
 */
export interface IReactoryRoleGroup {
  /** Stable identifier for the group — the module id or its FQN. */
  id: string;
  nameSpace: string;
  name: string;
  version: string;
  description?: string;
  priority: number;
  /** True for the core module, which the platform treats specially. */
  isCore: boolean;
  /** Roles contributed by this module alone, sorted alphabetically. */
  roles: string[];
}

/**
 * The complete role catalogue for a backend instance.
 */
export interface IReactoryRoleCatalogue {
  /**
   * Every role the backend accepts as an application role: platform roles plus
   * every role contributed by a module. Sorted, distinct.
   */
  roles: string[];
  /** Platform-provided core roles. Always assignable. */
  platformRoles: string[];
  /** Internal system elevation roles. Valid but flagged as internal. */
  systemRoles: string[];
  /** Module role groups, core module first, then by priority and name. */
  modules: IReactoryRoleGroup[];
  /**
   * Roles that come from the server's data rather than a module's code, e.g. one an
   * administrator set on an AI provider. Also in `roles`, and in their own groups.
   */
  accessRoles: string[];
}

/**
 * Where roles come from when an administrator defines them in data. A module registers one
 * at load; the catalogue asks it for its roles whenever the catalogue is read.
 */
export interface IReactoryRoleSource {
  /** Stable identifier; registering the same id again replaces the source. */
  id: string;
  nameSpace: string;
  name: string;
  version: string;
  description?: string;
  roles: (context: Reactory.Server.IReactoryContext) => Promise<string[]> | string[];
}

const roleSources = new Map<string, IReactoryRoleSource>();

export const registerRoleSource = (source: IReactoryRoleSource): void => {
  roleSources.set(source.id, source);
};

export const unregisterRoleSource = (id: string): void => {
  roleSources.delete(id);
};

const normaliseRole = (role: unknown): string | null => {
  if (typeof role !== 'string') return null;
  const trimmed = role.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const normaliseRoleList = (roles?: string[] | null): string[] => {
  if (!Array.isArray(roles)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const role of roles) {
    const normalised = normaliseRole(role);
    if (normalised && !seen.has(normalised)) {
      seen.add(normalised);
      result.push(normalised);
    }
  }
  return result.sort((a, b) => a.localeCompare(b));
};

/**
 * Builds the role catalogue for the given module set.
 *
 * Roles that a module declares but that are already provided by the platform
 * (`ANON`, `USER`, `ADMIN`, `DEVELOPER`, `SYSTEM`) are not repeated in that
 * module's group — they are reported once under `platformRoles` /
 * `systemRoles` so the operator sees each role exactly once. A module that only
 * uses platform roles contributes no group.
 *
 * @param modules the activated modules for the current context
 */
export const buildRoleCatalogue = (
  modules: Reactory.Server.IReactoryModule[] | null | undefined,
): IReactoryRoleCatalogue => {
  const platformRoles = [...REACTORY_PLATFORM_ROLES];
  const systemRoles = [...REACTORY_SYSTEM_ROLES];
  const reserved = new Set<string>([...platformRoles, ...systemRoles]);

  const groups: IReactoryRoleGroup[] = [];
  const allRoles = new Set<string>([...platformRoles, ...systemRoles]);

  for (const module of Array.isArray(modules) ? modules : []) {
    if (!module) continue;

    const declared = normaliseRoleList(module.roles);
    const distinctive = declared.filter((role) => !reserved.has(role));

    if (distinctive.length === 0) continue;

    distinctive.forEach((role) => allRoles.add(role));

    const nameSpace = module.nameSpace ?? '';
    const name = module.name ?? '';
    const version = module.version ?? '';
    const id =
      module.id ||
      (nameSpace && name
        ? `${nameSpace}.${name}${version ? `@${version}` : ''}`
        : name || nameSpace);

    groups.push({
      id,
      nameSpace,
      name,
      version,
      description: module.description,
      priority: typeof module.priority === 'number' ? module.priority : 100,
      isCore: id === 'reactory-core' || (nameSpace === 'core' && name === 'ReactoryServer'),
      roles: distinctive,
    });
  }

  groups.sort((a, b) => {
    if (a.isCore !== b.isCore) return a.isCore ? -1 : 1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    const aName = `${a.nameSpace}.${a.name}`;
    const bName = `${b.nameSpace}.${b.name}`;
    return aName.localeCompare(bName);
  });

  return {
    roles: Array.from(allRoles).sort((a, b) => a.localeCompare(b)),
    platformRoles: [...platformRoles].sort((a, b) => a.localeCompare(b)),
    systemRoles: [...systemRoles].sort((a, b) => a.localeCompare(b)),
    modules: groups,
    accessRoles: [],
  };
};

/**
 * The role catalogue with the roles that come from data: what the modules declare, plus what
 * each registered source reports. A role a module already declares is not repeated.
 *
 * A source that fails is logged and skipped. Its roles are then missing from the catalogue,
 * which an administrator can retry, rather than no catalogue at all.
 */
export const resolveRoleCatalogue = async (
  context: Reactory.Server.IReactoryContext,
): Promise<IReactoryRoleCatalogue> => {
  const catalogue = buildRoleCatalogue(context?.modules);
  const known = new Set<string>(catalogue.roles);
  const accessRoles: string[] = [];
  const groups: IReactoryRoleGroup[] = [];

  for (const source of roleSources.values()) {
    let provided: string[] = [];
    try {
      provided = normaliseRoleList(await source.roles(context));
    } catch (error) {
      context?.warn?.(`Role source ${source.id} failed; its roles are not in the catalogue: ${(error as Error)?.message}`);
      continue;
    }
    const added = provided.filter((role) => !known.has(role));
    if (added.length === 0) continue;
    added.forEach((role) => known.add(role));
    accessRoles.push(...added);
    groups.push({
      id: source.id,
      nameSpace: source.nameSpace,
      name: source.name,
      version: source.version,
      description: source.description,
      priority: 1000,
      isCore: false,
      roles: added,
    });
  }

  return {
    ...catalogue,
    roles: Array.from(known).sort((a, b) => a.localeCompare(b)),
    modules: [...catalogue.modules, ...groups],
    accessRoles: accessRoles.sort((a, b) => a.localeCompare(b)),
  };
};

/**
 * Returns the roles that a given role set does not cover, i.e. roles an
 * application asks for that no module (or the platform) provides.
 *
 * Comparison is exact after normalisation; role names are case sensitive by
 * convention (they are upper snake case).
 */
export const findUnknownRoles = (
  requested: string[],
  catalogue: IReactoryRoleCatalogue,
): string[] => {
  const available = new Set<string>(catalogue.roles);
  return normaliseRoleList(requested).filter((role) => !available.has(role));
};

/** Deduplicates and sorts a role list without dropping unknown values. */
export const normaliseRoles = (roles?: string[] | null): string[] => normaliseRoleList(roles);

export default buildRoleCatalogue;
