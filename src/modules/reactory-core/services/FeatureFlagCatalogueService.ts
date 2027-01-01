import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import ReactoryFeatureFlagModel from '../models/ReactoryFeatureFlag';

/**
 * Seeds the feature flag *catalogue* (`reactory_feature_flags`) from the flags
 * the loaded modules declare.
 *
 * A module declares flags in its own `featureFlags` array
 * (`src/modules/reactory-core/index.ts`), but nothing wrote those declarations
 * to Mongo, so `ReactoryFeatureFlagCatalogue` — which reads
 * `reactory_feature_flags` — always answered `[]` and the Application →
 * Feature Flags panel had nothing to offer.
 *
 * This module is the missing writer. It is deliberately *only* about the
 * catalogue of definitions: the per-tenant values live on
 * `ReactoryClient.featureFlags` and are seeded from the client config by
 * `ReactoryClient.onStartup`. Nothing here enables a flag for anyone.
 */

/** The roles a feature flag definition grants, by permission level. */
export interface IFeatureFlagPermissions {
  viewer: string[];
  editor: string[];
  admin: string[];
}

/**
 * A feature flag declaration, normalised: exactly the fields stored on the
 * `ReactoryFeatureFlag` document, so the mapping from a module declaration to
 * the stored row is the identity on this shape.
 */
export interface IFeatureFlagDeclaration {
  nameSpace: string;
  name: string;
  version: string;
  title: string;
  description?: string;
  permissions: IFeatureFlagPermissions;
  form?: string;
}

/**
 * A module as the seeder reads it. `featureFlags` is not part of the
 * server-side `IReactoryModule` typings, so it is read through this local
 * type rather than left silently unread.
 */
export type FeatureFlagModule = Reactory.Server.IReactoryModule & {
  featureFlags?: unknown;
};

/** The subset of the mongoose model the seeder needs (keeps it testable). */
export interface IFeatureFlagCatalogueModel {
  bulkWrite(
    operations: unknown[],
    options?: unknown,
  ): Promise<{ upsertedCount?: number; matchedCount?: number; modifiedCount?: number } | undefined>;
  deleteMany(filter: Record<string, unknown>): Promise<{ deletedCount?: number } | undefined>;
}

/** What a seed run did. */
export interface IFeatureFlagCatalogueSeedSummary {
  /** Whether the seed ran. False when there were no modules to read. */
  seeded: boolean;
  /** Declarations read from the modules. */
  total: number;
  /** Rows the seed created. */
  inserted: number;
  /** Rows that already existed and were rewritten. */
  updated: number;
  /** Rows removed because no module declares them any more. */
  removed: number;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const roleList = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.map(text).filter((role): role is string => role !== undefined))]
    : [];

const permissions = (value: unknown): IFeatureFlagPermissions => {
  const declared = (value ?? {}) as { viewer?: unknown; editor?: unknown; admin?: unknown };
  return {
    viewer: roleList(declared.viewer),
    editor: roleList(declared.editor),
    admin: roleList(declared.admin),
  };
};

/** The FQN a feature flag value references a definition by. */
export const featureFlagFqn = (flag: {
  nameSpace: string;
  name: string;
  version: string;
}): string => `${flag.nameSpace}.${flag.name}@${flag.version}`;

/**
 * The declarations one module supplies. A declaration without a `name` cannot
 * be referenced, so it is skipped; the namespace falls back to the module's own
 * and the version to `1.0.0`, matching the schema's defaults.
 */
const moduleDeclarations = (reactoryModule: FeatureFlagModule): IFeatureFlagDeclaration[] => {
  const declared = reactoryModule?.featureFlags;
  if (!Array.isArray(declared)) return [];
  const moduleNameSpace = text(reactoryModule.nameSpace);
  const declarations: IFeatureFlagDeclaration[] = [];
  for (const entry of declared) {
    if (!entry || typeof entry !== 'object') continue;
    const flag = entry as Record<string, unknown>;
    const name = text(flag.name);
    const nameSpace = text(flag.nameSpace) ?? moduleNameSpace;
    if (!name || !nameSpace) continue;
    const description = text(flag.description);
    const form = text(flag.form);
    declarations.push({
      nameSpace,
      name,
      version: text(flag.version) ?? '1.0.0',
      title: text(flag.title) ?? name,
      ...(description ? { description } : {}),
      permissions: permissions(flag.permissions),
      ...(form ? { form } : {}),
    });
  }
  return declarations;
};

/**
 * Every flag the loaded modules declare, one per FQN, ordered by FQN.
 * The first declaration of an FQN wins, so a module cannot shadow a flag
 * another module already claimed.
 */
export const collectFeatureFlagDeclarations = (
  modules: FeatureFlagModule[] | null | undefined,
): IFeatureFlagDeclaration[] => {
  const byFqn = new Map<string, IFeatureFlagDeclaration>();
  const list = Array.isArray(modules) ? modules : [];
  for (const reactoryModule of list) {
    if (!reactoryModule || typeof reactoryModule !== 'object') continue;
    for (const declaration of moduleDeclarations(reactoryModule)) {
      const fqn = featureFlagFqn(declaration);
      if (!byFqn.has(fqn)) byFqn.set(fqn, declaration);
    }
  }
  return [...byFqn.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, declaration]) => declaration);
};

const emptySummary: IFeatureFlagCatalogueSeedSummary = {
  seeded: false,
  total: 0,
  inserted: 0,
  updated: 0,
  removed: 0,
};

/**
 * Reconcile `reactory_feature_flags` with what the modules declare.
 *
 * Upserts by `(nameSpace, name, version)` so a re-run never duplicates a flag,
 * and deletes every row no module declares any more. With no modules at all
 * (a context that never loaded them) nothing is touched: an empty catalogue is
 * not evidence that every flag was removed.
 */
export const seedFeatureFlagCatalogue = async (
  model: IFeatureFlagCatalogueModel,
  modules: FeatureFlagModule[] | null | undefined,
): Promise<IFeatureFlagCatalogueSeedSummary> => {
  if (!Array.isArray(modules) || modules.length === 0) return { ...emptySummary };

  const declarations = collectFeatureFlagDeclarations(modules);
  const operations = declarations.map((declaration) => ({
    updateOne: {
      filter: {
        nameSpace: declaration.nameSpace,
        name: declaration.name,
        version: declaration.version,
      },
      update: { $set: { ...declaration } },
      upsert: true,
    },
  }));

  let inserted = 0;
  let updated = 0;
  if (operations.length > 0) {
    const write = await model.bulkWrite(operations, { ordered: false });
    inserted = write?.upsertedCount ?? 0;
    updated = write?.matchedCount ?? Math.max(operations.length - inserted, 0);
  }

  const declaredKeys = declarations.map((declaration) => ({
    nameSpace: declaration.nameSpace,
    name: declaration.name,
    version: declaration.version,
  }));
  const removal = await model.deleteMany(declaredKeys.length > 0 ? { $nor: declaredKeys } : {});
  const removed = removal?.deletedCount ?? 0;

  return { seeded: true, total: declarations.length, inserted, updated, removed };
};

/**
 * Startup service that seeds the feature flag catalogue from the loaded
 * modules. Registered with the module so `startServices` runs `onStartup` on
 * every server boot; re-running is safe.
 */
@service({
  id: 'core.FeatureFlagCatalogueService@1.0.0',
  nameSpace: 'core',
  name: 'FeatureFlagCatalogueService',
  version: '1.0.0',
  description: 'Seeds the feature flag catalogue (reactory_feature_flags) from the flags loaded modules declare',
  serviceType: 'data',
  lifeCycle: 'singleton',
})
export class FeatureFlagCatalogueService {
  name: string;
  nameSpace: string;
  version: string = '1.0.0';
  description?: string;
  tags?: string[];
  context: Reactory.Server.IReactoryContext;

  constructor(_props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  /** Reconcile the catalogue with the modules loaded for this context. */
  async seed(): Promise<IFeatureFlagCatalogueSeedSummary> {
    return seedFeatureFlagCatalogue(
      ReactoryFeatureFlagModel as unknown as IFeatureFlagCatalogueModel,
      this.context?.modules as FeatureFlagModule[],
    );
  }

  async onStartup(): Promise<void> {
    try {
      const summary = await this.seed();
      if (summary.seeded === false) {
        this.context?.log?.(
          'No modules on the context, feature flag catalogue left untouched',
          {},
          'warning',
          'core.FeatureFlagCatalogueService',
        );
        return;
      }
      this.context?.log?.(
        `Feature flag catalogue: ${summary.total} declared, ${summary.inserted} inserted, `
          + `${summary.updated} updated, ${summary.removed} removed`,
        { summary },
        'info',
        'core.FeatureFlagCatalogueService',
      );
    } catch (error) {
      // A catalogue that failed to seed must not take the boot down: the
      // per-tenant flags are unaffected and the next start retries.
      this.context?.error?.(
        `Feature flag catalogue seed failed - ${error?.message ?? 'unknown error'}`,
        error,
        'core.FeatureFlagCatalogueService',
      );
    }
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    this.context = context;
    return true;
  }
}

export default FeatureFlagCatalogueService;
