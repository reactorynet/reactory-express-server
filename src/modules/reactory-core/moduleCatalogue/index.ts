import Reactory from '@reactorynet/reactory-core';

/**
 * The module catalogue: what each loaded backend module supplies.
 *
 * Built at request time from `context.modules`, so it always matches what the
 * running server has loaded. Each entry lists the module's workflows, the AI
 * personas registered from its `ai/persona` folder, the macros and tools it
 * declares for the reactor, its services and forms, and the roles it uses.
 */

/** One thing a module supplies. */
export interface IReactoryModuleItem {
  /** `nameSpace.name@version` when the item has all three, otherwise its name. */
  id: string;
  name: string;
  description?: string;
}

export interface IReactoryModuleEntry {
  /** The module id, or its FQN when no id is set. */
  id: string;
  nameSpace: string;
  name: string;
  version: string;
  description?: string;
  priority: number;
  dependencies: string[];
  workflows: IReactoryModuleItem[];
  personas: IReactoryModuleItem[];
  macros: IReactoryModuleItem[];
  tools: IReactoryModuleItem[];
  services: IReactoryModuleItem[];
  forms: IReactoryModuleItem[];
  featureFlags: IReactoryModuleItem[];
  roles: string[];
}

/** Suffix AIPersonaProvider gives the component it registers for each persona. */
const PERSONA_COMPONENT_SUFFIX = 'AIPersona';

type Named = { nameSpace?: unknown; name?: unknown; version?: unknown; description?: unknown; title?: unknown };

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

/** An item from a component-like definition (`nameSpace`, `name`, `version`). */
const componentItem = (definition: unknown): IReactoryModuleItem | null => {
  if (!definition || typeof definition !== 'object') return null;
  const named = definition as Named;
  const name = text(named.name);
  if (!name) return null;
  const nameSpace = text(named.nameSpace);
  const version = text(named.version);
  const description = text(named.description) ?? text(named.title);
  return {
    id: nameSpace && version ? `${nameSpace}.${name}@${version}` : name,
    name,
    ...(description ? { description } : {}),
  };
};

/** A reactor tool: `{ type: 'function', function: { name, description } }`. */
const toolItem = (definition: unknown): IReactoryModuleItem | null => {
  const fn = (definition as { function?: { name?: unknown; description?: unknown } } | null)?.function;
  const name = text(fn?.name);
  if (!name) return null;
  const description = text(fn?.description);
  return { id: name, name, ...(description ? { description } : {}) };
};

/**
 * A feature flag the module declares (`featureFlags`). Its item id is the FQN a
 * tenant's flag value references it by, and its description is the flag's
 * title, which is the label an administrator picks it by.
 */
const featureFlagItem = (definition: unknown): IReactoryModuleItem | null => {
  const flag = definition as Named | null;
  const name = text(flag?.name);
  if (!name) return null;
  const nameSpace = text(flag?.nameSpace);
  const version = text(flag?.version);
  const description = text(flag?.title) ?? text(flag?.description);
  return {
    id: nameSpace && version ? `${nameSpace}.${name}@${version}` : name,
    name,
    ...(description ? { description } : {}),
  };
};

/**
 * A persona registered against the module by AIPersonaProvider: a model named
 * `<personaId>AIPersona` whose component is the persona. The item id is the
 * persona id, as `ReactorPersonas` reports it.
 */
const personaItem = (definition: unknown): IReactoryModuleItem | null => {
  const model = definition as { name?: unknown; component?: { id?: unknown; name?: unknown; description?: unknown } } | null;
  const modelName = text(model?.name);
  if (!modelName || !modelName.endsWith(PERSONA_COMPONENT_SUFFIX)) return null;
  const id = text(model?.component?.id);
  if (!id) return null;
  const description = text(model?.component?.description);
  return { id, name: text(model?.component?.name) ?? id, ...(description ? { description } : {}) };
};

/** Items from a list, without blanks or repeated ids, sorted by name. */
const items = (list: unknown, toItem: (definition: unknown) => IReactoryModuleItem | null): IReactoryModuleItem[] => {
  if (!Array.isArray(list)) return [];
  const byId = new Map<string, IReactoryModuleItem>();
  for (const definition of list) {
    const item = toItem(definition);
    if (item && !byId.has(item.id)) byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
};

const strings = (list: unknown): string[] =>
  Array.isArray(list)
    ? [...new Set(list.map(text).filter((value): value is string => value !== undefined))].sort()
    : [];

/** The catalogue entry for one module. */
export const describeModule = (reactoryModule: Reactory.Server.IReactoryModule): IReactoryModuleEntry => {
  const nameSpace = text(reactoryModule.nameSpace) ?? '';
  const name = text(reactoryModule.name) ?? '';
  const version = text(reactoryModule.version) ?? '';
  const description = text(reactoryModule.description);
  const reactor = (reactoryModule as { reactor?: { macros?: unknown; tools?: unknown } }).reactor;
  // `featureFlags` is not on the server-side IReactoryModule typings, but core
  // declares its flags there, so read it through the cast.
  const featureFlags = (reactoryModule as { featureFlags?: unknown }).featureFlags;
  return {
    id: text(reactoryModule.id) ?? `${nameSpace}.${name}@${version}`,
    nameSpace,
    name,
    version,
    ...(description ? { description } : {}),
    priority: typeof reactoryModule.priority === 'number' ? reactoryModule.priority : 0,
    dependencies: strings(reactoryModule.dependencies),
    workflows: items(reactoryModule.workflows, componentItem),
    personas: items(reactoryModule.models, personaItem),
    macros: items(reactor?.macros, componentItem),
    tools: items(reactor?.tools, toolItem),
    services: items(reactoryModule.services, componentItem),
    forms: items(reactoryModule.forms, componentItem),
    featureFlags: items(featureFlags, featureFlagItem),
    roles: strings(reactoryModule.roles),
  };
};

/** Every loaded module, by priority then name. Tolerates a missing module list. */
export const buildModuleCatalogue = (
  modules: Reactory.Server.IReactoryModule[] | null | undefined,
): IReactoryModuleEntry[] =>
  (Array.isArray(modules) ? modules : [])
    .filter((reactoryModule) => reactoryModule && typeof reactoryModule === 'object')
    .map(describeModule)
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
