import Reactory from '@reactorynet/reactory-core';

/**
 * The environment catalogue: every environment variable the loaded modules
 * declare in their `env` property, merged so that each key appears once.
 *
 * Secret values never leave this file: a variable that is a secret is described
 * without its value and without its default.
 */

/** One entry of a module's `env` property. */
export interface IEnvironmentVariableDeclaration {
  key: string;
  description?: string;
  defaultValue?: string;
  secret?: boolean;
  componentFqn?: string;
}

/** A variable after the declarations of all modules are merged. */
export interface IEnvironmentVariableDefinition extends IEnvironmentVariableDeclaration {
  secret: boolean;
  /** The ids of the modules that declare the variable. */
  modules: string[];
}

/** A variable as the API returns it. */
export interface IEnvironmentVariable {
  id: string;
  key: string;
  description: string | null;
  defaultValue: string | null;
  /** The value in this process. Always null for a secret. */
  value: string | null;
  isSet: boolean;
  secret: boolean;
  componentFqn: string | null;
  modules: string[];
}

type Env = Record<string, string | undefined>;

const SECRET_KEY_PATTERN =
  /PASSWORD|PASSWD|PWD|SECRET|TOKEN|CREDENTIAL|SIGNING|PRIVATE|_PASS$|_KEY$|CONNECTION_STRING/i;

/** A URL that carries a password, such as a connection string. */
const URL_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#]*:[^\s/?#]*@/i;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

/** Whether a declaration is a secret. A key that looks like one counts unless it says otherwise. */
const isSecretDeclaration = (declaration: IEnvironmentVariableDeclaration): boolean =>
  typeof declaration.secret === 'boolean' ? declaration.secret : SECRET_KEY_PATTERN.test(declaration.key);

const moduleId = (reactoryModule: Reactory.Server.IReactoryModule): string =>
  text(reactoryModule.id) ?? `${reactoryModule.nameSpace}.${reactoryModule.name}@${reactoryModule.version}`;

/**
 * The variables declared by the modules, one entry for each key, sorted by key.
 *
 * Modules are read in the order they are loaded, and the first one to give a
 * description, default or editor wins. A variable is a secret when any module
 * says it is, so one module cannot expose the secret of another.
 */
export const buildEnvironmentDefinitions = (
  modules: Reactory.Server.IReactoryModule[] | null | undefined,
): IEnvironmentVariableDefinition[] => {
  const byKey = new Map<string, IEnvironmentVariableDefinition>();

  for (const reactoryModule of Array.isArray(modules) ? modules : []) {
    const declarations = reactoryModule?.env as IEnvironmentVariableDeclaration[] | undefined;
    if (!Array.isArray(declarations)) continue;
    const id = moduleId(reactoryModule);

    for (const declaration of declarations) {
      const key = text(declaration?.key);
      if (!key) continue;
      const current = byKey.get(key) ?? { key, secret: false, modules: [] };
      byKey.set(key, {
        key,
        description: current.description ?? text(declaration.description),
        defaultValue: current.defaultValue ?? text(declaration.defaultValue),
        componentFqn: current.componentFqn ?? text(declaration.componentFqn),
        secret: current.secret || isSecretDeclaration({ ...declaration, key }),
        modules: current.modules.includes(id) ? current.modules : [...current.modules, id],
      });
    }
  }

  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
};

/**
 * The variable as it may be shown. A value that contains a password, such as a
 * connection string, is treated as a secret even when it is not declared as one.
 */
export const describeEnvironmentVariable = (
  definition: IEnvironmentVariableDefinition,
  env: Env = process.env,
): IEnvironmentVariable => {
  const value = env[definition.key];
  const secret =
    definition.secret ||
    URL_WITH_PASSWORD.test(value ?? '') ||
    URL_WITH_PASSWORD.test(definition.defaultValue ?? '');

  return {
    id: definition.key,
    key: definition.key,
    description: definition.description ?? null,
    defaultValue: secret ? null : definition.defaultValue ?? null,
    value: secret ? null : value ?? null,
    isSet: value !== undefined && value !== '',
    secret,
    componentFqn: definition.componentFqn ?? null,
    modules: definition.modules,
  };
};

/**
 * The definitions that match a search. Values are never searched: a match would
 * reveal something about a secret.
 */
export const searchEnvironmentDefinitions = (
  definitions: IEnvironmentVariableDefinition[],
  search?: string | null,
): IEnvironmentVariableDefinition[] => {
  const term = text(search)?.toLowerCase();
  if (!term) return definitions;
  return definitions.filter(({ key, description, modules }) =>
    [key, description ?? '', ...modules].some((candidate) => candidate.toLowerCase().includes(term)),
  );
};
