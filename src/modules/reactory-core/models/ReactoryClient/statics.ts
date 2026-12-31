import Reactory from "@reactorynet/reactory-core";
import mongoose from "mongoose";
import crypto from "crypto";
import logger from "@reactory/server-core/logging";
import CoreData from "@reactory/server-core/data";
import { ReactoryClientValidationError } from "@reactory/server-core/exceptions";
import { isNil, isEqual } from "lodash";
import Menu from "../Menu";
import ClientComponent from "../ClientComponent";
import User from "../User";
import { strongRandom } from "@reactory/server-core/utils";
import { ObjectId } from "mongodb";
import { acquireMasterLock, inspectMasterLock, MasterLock } from "../../utils/MasterLock";
// Type-only import (erased at runtime, so no models <- service cycle): the
// concrete service accepts an explicit execution context on its mutating
// methods, which the shared interface does not declare yet.
import type { OrganizationService } from "../../services/OrganizationService";
import { buildRoleCatalogue, findUnknownRoles, normaliseRoles } from "../../roles";
import { RUNTIME_ROUTE_ORIGIN } from "../../types/Artifact";

const { clients } = CoreData;

/**
 * Resolves the ReactoryClient model lazily.
 *
 * schema.ts imports this file for its statics and this file needs the model, so
 * a top-level import closes the cycle: whoever imported this module first left
 * the schema holding `undefined` and the model silently lost onStartup,
 * onShutdown and upsertFromConfig. Reading the model at call time keeps the
 * statics attached whatever order the two modules are loaded in.
 */
const getReactoryClientModel = (): mongoose.Model<any> => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const modelModule = require(".");
  return modelModule?.default ?? modelModule;
};

const CLIENT_CONFIGURATION_LOCK = "reactory-client-configuration-startup";
let clientConfigurationMasterLock: MasterLock | null = null;
/** Pending retry of the client configuration startup, cleared on shutdown. */
let clientConfigurationRetryTimer: NodeJS.Timeout | null = null;
const clientLifecycleHooks = new Map<
  string,
  {
    config: Reactory.Server.IReactoryClientConfig;
    client: Reactory.Models.ReactoryClientDocument;
  }
>();

/**
 * How long an instance that could not take the client configuration startup
 * lock keeps trying.
 *
 * The lock is a leader lock: its holder renews the lease while it lives and
 * releases it in onShutdown, so a live pod is never overtaken. An instance that
 * died without running onShutdown (a dev restart, a SIGKILL, a crashed
 * container) leaves its lease behind until it expires (default 5 minutes, see
 * REACTORY_CLIENT_CONFIGURATION_LOCK_TTL_MS). Previously that single failed
 * attempt logged one info line and skipped client configuration for the whole
 * boot, so routes added to the config never reached the database
 * (REACTORY-302016408). Retrying for at least one lease window means a stale
 * lease is taken over instead of silently dropping the reconciliation.
 */
export interface IClientConfigStartupRetryPolicy {
  /** Retries after the first attempt. 0 disables the retry. */
  attempts: number;
  /** Delay between attempts, in milliseconds. */
  delayMs: number;
}

const DEFAULT_STARTUP_RETRY_ATTEMPTS = 20;
const DEFAULT_STARTUP_RETRY_DELAY_MS = 15_000;

/**
 * Reads the startup retry policy from the environment.
 * REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS (default 20) and
 * REACTORY_CLIENT_CONFIGURATION_RETRY_DELAY_MS (default 15000) give 5 minutes of
 * coverage, matching the default lock lease.
 */
export const resolveClientConfigStartupRetryPolicy = (
  env: NodeJS.ProcessEnv = process.env
): IClientConfigStartupRetryPolicy => {
  const parse = (value: string | undefined, fallback: number, minimum: number) => {
    const parsed = Number.parseInt(value ?? "", 10);
    return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
  };

  return {
    attempts: parse(
      env.REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS,
      DEFAULT_STARTUP_RETRY_ATTEMPTS,
      0
    ),
    delayMs: parse(
      env.REACTORY_CLIENT_CONFIGURATION_RETRY_DELAY_MS,
      DEFAULT_STARTUP_RETRY_DELAY_MS,
      1
    ),
  };
};

/**
 * Per-collection counts of one client configuration reconciliation.
 */
export interface IClientConfigSyncCounts {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: number;
}

/**
 * What reconciling a client configuration into the database did. Logged per
 * client at startup and returned by {@link syncClientConfig}.
 */
export interface IClientConfigSyncSummary {
  clientKey: string;
  clientId: string | null;
  routes: IClientConfigSyncCounts;
  menus: IClientConfigSyncCounts;
  /** Human-readable failure messages, empty when the sync completed cleanly. */
  messages: string[];
}

const emptySyncCounts = (): IClientConfigSyncCounts => ({
  added: 0,
  updated: 0,
  removed: 0,
  unchanged: 0,
  errors: 0,
});

/**
 * Builds the summary of a reconciliation from the route and menu sync results.
 * Exported so the shape logged at startup and returned by the forced sync is
 * covered by tests.
 */
export const buildClientConfigSyncSummary = (
  clientKey: string,
  clientId: string | null,
  routeSync: RouteSyncResult | null,
  menuSync: MenuSyncResult | null
): IClientConfigSyncSummary => {
  const messages: string[] = [];

  (routeSync?.errors ?? []).forEach((entry: any) => {
    messages.push(`route ${entry?.routeKey ?? "unknown"}: ${entry?.error}`);
  });
  (menuSync?.errors ?? []).forEach((entry: any) => {
    messages.push(`menu ${entry?.menuKey ?? "unknown"}: ${entry?.error}`);
  });

  return {
    clientKey,
    clientId,
    routes: routeSync
      ? {
          added: routeSync.added,
          updated: routeSync.updated,
          removed: routeSync.removed,
          unchanged: routeSync.unchanged,
          errors: routeSync.errors.length,
        }
      : emptySyncCounts(),
    menus: menuSync
      ? {
          added: menuSync.added,
          updated: menuSync.updated,
          removed: menuSync.removed,
          unchanged: 0,
          errors: menuSync.errors.length,
        }
      : emptySyncCounts(),
    messages,
  };
};

/**
 * One line an operator can read at info level: what a client configuration
 * reconciliation did to its routes and menus.
 */
export const describeClientConfigSync = (summary: IClientConfigSyncSummary): string =>
  `Client configuration sync for ${summary.clientKey}: ` +
  `routes +${summary.routes.added} ~${summary.routes.updated} -${summary.routes.removed} ` +
  `=${summary.routes.unchanged}${
    summary.routes.errors > 0 ? ` (${summary.routes.errors} errors)` : ""
  }, ` +
  `menus +${summary.menus.added} ~${summary.menus.updated} -${summary.menus.removed}` +
  `${summary.menus.errors > 0 ? ` (${summary.menus.errors} errors)` : ""}`;

const logClientConfigSyncSummary = (origin: string, summary: IClientConfigSyncSummary): void => {
  logger.info(`${describeClientConfigSync(summary)} [${origin}]`, {
    origin,
    clientKey: summary.clientKey,
    routes: summary.routes,
    menus: summary.menus,
  });

  if (summary.messages.length > 0) {
    logger.warn(
      `${summary.messages.length} client configuration sync error(s) for ${summary.clientKey}`,
      summary.messages
    );
  }
};

/**
 * Telemetry metrics for client configuration operations
 * These are initialized on-demand during operations
 */
interface ClientConfigTelemetry {
  clientUpsertCounter?: Reactory.Telemetry.ICounter;
  clientUpsertDuration?: Reactory.Telemetry.IHistogram;
  clientUpsertErrorCounter?: Reactory.Telemetry.ICounter;
  routeSyncCounter?: Reactory.Telemetry.ICounter;
  routeSyncDuration?: Reactory.Telemetry.IHistogram;
  routeSyncErrorCounter?: Reactory.Telemetry.ICounter;
  menuSyncCounter?: Reactory.Telemetry.ICounter;
  menuSyncErrorCounter?: Reactory.Telemetry.ICounter;
  componentInstallCounter?: Reactory.Telemetry.ICounter;
  componentInstallDuration?: Reactory.Telemetry.IHistogram;
  userCreationCounter?: Reactory.Telemetry.ICounter;
  userCreationErrorCounter?: Reactory.Telemetry.ICounter;
}

/**
 * Initialize telemetry metrics for client configuration operations
 */
const initializeTelemetry = (
  context?: Reactory.Server.IReactoryContext
): ClientConfigTelemetry => {
  if (!context?.telemetry) {
    return {};
  }

  try {
    const { telemetry } = context;

    return {
      clientUpsertCounter: telemetry.createCounter("client_config_upsert_total", {
        description: "Total number of client configuration upserts",
        persist: true,
      }),
      clientUpsertDuration: telemetry.createHistogram(
        "client_config_upsert_duration_seconds",
        {
          description: "Duration of client configuration upsert operations",
          unit: "seconds",
          persist: true,
        }
      ),
      clientUpsertErrorCounter: telemetry.createCounter(
        "client_config_upsert_errors_total",
        {
          description: "Total number of client configuration upsert errors",
          persist: true,
        }
      ),
      routeSyncCounter: telemetry.createCounter("client_route_sync_total", {
        description: "Total number of route synchronization operations",
        persist: true,
      }),
      routeSyncDuration: telemetry.createHistogram(
        "client_route_sync_duration_seconds",
        {
          description: "Duration of route synchronization operations",
          unit: "seconds",
          persist: true,
        }
      ),
      routeSyncErrorCounter: telemetry.createCounter(
        "client_route_sync_errors_total",
        {
          description: "Total number of route synchronization errors",
          persist: true,
        }
      ),
      menuSyncCounter: telemetry.createCounter("client_menu_sync_total", {
        description: "Total number of menu synchronization operations",
        persist: true,
      }),
      menuSyncErrorCounter: telemetry.createCounter(
        "client_menu_sync_errors_total",
        {
          description: "Total number of menu synchronization errors",
          persist: true,
        }
      ),
      componentInstallCounter: telemetry.createCounter(
        "client_component_install_total",
        {
          description: "Total number of component installations",
          persist: true,
        }
      ),
      componentInstallDuration: telemetry.createHistogram(
        "client_component_install_duration_seconds",
        {
          description: "Duration of component installation operations",
          unit: "seconds",
          persist: true,
        }
      ),
      userCreationCounter: telemetry.createCounter("client_user_creation_total", {
        description: "Total number of users created during client configuration",
        persist: true,
      }),
      userCreationErrorCounter: telemetry.createCounter(
        "client_user_creation_errors_total",
        {
          description: "Total number of user creation errors",
          persist: true,
        }
      ),
    };
  } catch (error) {
    logger.debug("Failed to initialize client config telemetry", { error });
    return {};
  }
};

/**
 * Result of route synchronization operation
 */
interface RouteSyncResult {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: Array<{ routeKey: string; error: any }>;
}

/**
 * Synchronize routes for a client configuration
 * This ensures the database holds every route in the config, and no others
 * except those added at runtime (see RUNTIME_ROUTE_ORIGIN)
 */
export const synchronizeRoutes = async (
  clientDocument: Reactory.Models.ReactoryClientDocument,
  configRoutes: Reactory.Routing.IReactoryRoute[],
  telemetry?: ClientConfigTelemetry
): Promise<RouteSyncResult> => {
  const startTime = Date.now();
  const result: RouteSyncResult = {
    added: 0,
    updated: 0,
    removed: 0,
    unchanged: 0,
    errors: [],
  };

  try {
    logger.info(
      `Synchronizing ${configRoutes.length} routes for client ${clientDocument.name}`
    );

    // Get existing routes from the document
    const existingRoutes = clientDocument.routes || [];
    // Identity is key, falling back to path — match the same rule used when
    // processing each configured route so keyless routes reconcile correctly.
    const configRouteKeys = new Set(
      configRoutes.map((r: any) => r.key || r.path).filter(Boolean)
    );
    const existingRouteMap = new Map(
      existingRoutes.map((r: any) => [r.key || r.path, r])
    );

    // Track which routes to keep
    const updatedRoutes: Reactory.Routing.IReactoryRoute[] = [];

    // Process each route from the configuration
    for (const configRoute of configRoutes) {
      const routeKey = configRoute.key || configRoute.path;

      if (!routeKey) {
        logger.warn("Route without key or path, skipping", { route: configRoute });
        result.errors.push({
          routeKey: "unknown",
          error: "Route missing key and path",
        });
        continue;
      }

      try {
        const cleanConfigRoute: any = { ...configRoute };
        if (cleanConfigRoute._id && !mongoose.isValidObjectId(cleanConfigRoute._id)) {
          delete cleanConfigRoute._id;
        }
        if (cleanConfigRoute.id && !mongoose.isValidObjectId(cleanConfigRoute.id)) {
          delete cleanConfigRoute.id;
        }

        const existingRoute = existingRouteMap.get(routeKey);

        if (existingRoute) {
          // Check if route has changed
          const hasChanges = !isEqual(
            {
              ...existingRoute,
              // Exclude fields that might differ but aren't significant
              _id: undefined,
              id: undefined,
            },
            {
              ...cleanConfigRoute,
              _id: undefined,
              id: undefined,
            }
          );

          if (hasChanges) {
            logger.debug(`Route ${routeKey} has changes, updating`);
            updatedRoutes.push({ ...cleanConfigRoute, key: routeKey });
            result.updated++;
          } else {
            // Keep existing route as-is
            updatedRoutes.push(existingRoute as any);
            result.unchanged++;
          }
        } else {
          // New route
          logger.debug(`Adding new route ${routeKey}`);
          updatedRoutes.push({ ...cleanConfigRoute, key: routeKey });
          result.added++;
        }
      } catch (routeError) {
        logger.error(`Error processing route ${routeKey}`, routeError);
        result.errors.push({ routeKey, error: routeError });
        if (telemetry?.routeSyncErrorCounter) {
          telemetry.routeSyncErrorCounter.add(1, {
            clientKey: clientDocument.key,
            routeKey,
            errorType: "processing_error",
          });
        }
      }
    }

    // Identify removed routes. A route that was added while the server ran is in
    // no configuration file, so it is kept rather than treated as removed, unless
    // the configuration has since claimed its path.
    const configPaths = new Set(configRoutes.map((r: any) => r.path).filter(Boolean));
    for (const [existingKey, existingRoute] of existingRouteMap) {
      if (configRouteKeys.has(existingKey)) continue;
      if (
        (existingRoute as any).origin === RUNTIME_ROUTE_ORIGIN &&
        !configPaths.has((existingRoute as any).path)
      ) {
        updatedRoutes.push(existingRoute as any);
        result.unchanged++;
      } else {
        logger.debug(`Route ${existingKey} removed from configuration`);
        result.removed++;
      }
    }

    // Update the client document with synchronized routes
    clientDocument.routes = updatedRoutes as any;
    if (typeof clientDocument.markModified === "function") {
      clientDocument.markModified("routes");
    }

    const duration = (Date.now() - startTime) / 1000;

    logger.info(
      `Route synchronization complete for ${clientDocument.name}: ` +
        `${result.added} added, ${result.updated} updated, ` +
        `${result.removed} removed, ${result.unchanged} unchanged, ` +
        `${result.errors.length} errors`,
      { duration }
    );

    if (telemetry?.routeSyncCounter) {
      telemetry.routeSyncCounter.add(1, {
        clientKey: clientDocument.key,
        added: result.added.toString(),
        updated: result.updated.toString(),
        removed: result.removed.toString(),
        hasErrors: (result.errors.length > 0).toString(),
      });
    }

    if (telemetry?.routeSyncDuration) {
      telemetry.routeSyncDuration.record(duration, {
        clientKey: clientDocument.key,
      });
    }

    return result;
  } catch (error) {
    logger.error(
      `Failed to synchronize routes for ${clientDocument.name}`,
      error
    );
    if (telemetry?.routeSyncErrorCounter) {
      telemetry.routeSyncErrorCounter.add(1, {
        clientKey: clientDocument.key,
        errorType: "sync_failed",
      });
    }
    throw error;
  }
};

/**
 * Result of menu synchronization operation
 */
interface MenuSyncResult {
  added: number;
  updated: number;
  removed: number;
  errors: Array<{ menuKey: string; error: any }>;
}

/**
 * Menu entries in config files use human-readable string ids
 * (id: pricing-fees) while MenuEntrySchema.id is an ObjectId — passing
 * them through makes the whole entry fail its embedded cast and the menu
 * silently keeps its previous state. Strip non-ObjectId ids recursively.
 */
const sanitizeMenuEntries = (entries: any[] = []): any[] =>
  (Array.isArray(entries) ? entries : []).map((entry) => {
    const { id, items, ...rest } = entry || {};
    return {
      ...rest,
      ...(id && mongoose.isValidObjectId(id) ? { id } : {}),
      ...(Array.isArray(items) ? { items: sanitizeMenuEntries(items) } : {}),
    };
  });

/**
 * Synchronize menus for a client configuration.
 *
 * Menus live in their own collection, so unlike routes they cannot be replaced
 * wholesale by assigning an embedded array. This performs a reconcile against
 * the source configuration:
 *   - every menu declared in config is upserted (matched by client + key)
 *   - every stored menu for the client whose key is no longer declared is deleted
 * The client's `menus` reference array is rewritten to the reconciled set.
 */
const synchronizeMenus = async (
  clientDocument: Reactory.Models.ReactoryClientDocument,
  configMenus: Reactory.UX.IReactoryMenuConfig[],
  telemetry?: ClientConfigTelemetry
): Promise<{ refs: any[]; result: MenuSyncResult }> => {
  const result: MenuSyncResult = { added: 0, updated: 0, removed: 0, errors: [] };
  const refs: any[] = [];

  const normalizeKey = (value: unknown) => String(value ?? "").toLowerCase();
  const configKeys = new Set(
    configMenus.map((m) => normalizeKey((m as any).key)).filter(Boolean)
  );

  // Snapshot existing menus so we can report adds/updates and compute removals.
  const existingMenus = (await Menu.find({ client: clientDocument._id }).lean()) as any[];
  const existingByKey = new Map<string, any>(
    existingMenus.map((m) => [normalizeKey(m.key), m])
  );

  for (const menuDef of configMenus) {
    const rawKey = (menuDef as any).key;
    const menuKey = normalizeKey(rawKey);

    if (!menuKey) {
      logger.warn(`Menu without key for client ${clientDocument.name}, skipping`);
      result.errors.push({ menuKey: "unknown", error: "Menu missing key" });
      continue;
    }

    try {
      const now = new Date();
      // Never let a config-supplied createdAt/updatedAt collide with our $setOnInsert.
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...menuFields } =
        (menuDef as any) || {};

      const menuFound: any = await Menu.findOneAndUpdate(
        { client: clientDocument._id, key: rawKey },
        {
          $set: {
            ...menuFields,
            entries: sanitizeMenuEntries((menuDef as any).entries),
            client: clientDocument._id,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      if (menuFound && menuFound._id) {
        refs.push(menuFound._id);
        if (existingByKey.has(menuKey)) result.updated++;
        else result.added++;

        if (telemetry?.menuSyncCounter) {
          telemetry.menuSyncCounter.add(1, {
            clientKey: clientDocument.key,
            menuKey: rawKey,
          });
        }
      }
    } catch (menuErr) {
      logger.error(`Error synchronizing menu ${rawKey}`, menuErr);
      result.errors.push({ menuKey: rawKey, error: menuErr });
      if (telemetry?.menuSyncErrorCounter) {
        telemetry.menuSyncErrorCounter.add(1, {
          clientKey: clientDocument.key,
          menuKey: rawKey,
        });
      }
    }
  }

  // Reconcile removals: stored menus for this client no longer declared in config.
  const removedIds = existingMenus
    .filter((m) => !configKeys.has(normalizeKey(m.key)))
    .map((m) => m._id);

  if (removedIds.length > 0) {
    const removal = await Menu.deleteMany({ _id: { $in: removedIds } });
    result.removed = (removal as any)?.deletedCount ?? removedIds.length;
    logger.info(
      `Removed ${result.removed} menu(s) no longer present in configuration for ${clientDocument.name}`,
      { menuIds: removedIds.map((id) => String(id)) }
    );
  }

  logger.info(
    `Menu synchronization complete for ${clientDocument.name}: ` +
      `${result.added} added, ${result.updated} updated, ` +
      `${result.removed} removed, ${result.errors.length} errors`
  );

  return { refs, result };
};

/**
 * Ensures a browser-facing public key exists on the tenant document (WP-A4).
 * Precedence: explicit config value > existing stored value > generated value.
 * Generation happens once; the value is logged so it can be copied into the
 * PWA env (REACT_APP_CLIENT_PUBLIC_KEY) or exported via toClientEnv().
 */
export const ensurePublicKey = (
  reactoryClient: Reactory.Models.ReactoryClientDocument,
  clientConfig: Partial<Reactory.Models.IReactoryClient>
) => {
  const doc = reactoryClient as unknown as { publicKey?: string; browserAuth?: string; key: string; markModified?: (f: string) => void };
  const configured = (clientConfig as { publicKey?: string }).publicKey;
  if (configured && configured.trim() !== '') {
    if (doc.publicKey !== configured) {
      doc.publicKey = configured;
      if (typeof doc.markModified === 'function') doc.markModified('publicKey');
    }
  } else if (!doc.publicKey) {
    doc.publicKey = crypto.randomBytes(32).toString('hex');
    if (typeof doc.markModified === 'function') doc.markModified('publicKey');
    logger.warn(
      `No publicKey configured for client "${doc.key}"; generated one. Set REACT_APP_CLIENT_PUBLIC_KEY=${doc.publicKey} in the PWA env, or add publicKey to the client config to pin it.`
    );
  }
  if (!doc.browserAuth) {
    doc.browserAuth = 'origin';
  }
};

/**
 * Helper to re-process password and salt for a ReactoryClient document
 */
const processClientPasswordAndSalt = async (
  reactoryClient: Reactory.Models.ReactoryClientDocument,
  clientConfig: Partial<Reactory.Models.IReactoryClient>
) => {
  if (clientConfig.password) {
    // If the password in config is already a 128-char hex sha512 hash (e.g. from an exported config.yaml)
    if (/^[0-9a-f]{128}$/i.test(clientConfig.password) || clientConfig.password.startsWith('pbkdf2$')) {
      reactoryClient.password = clientConfig.password;
      if (clientConfig.salt && clientConfig.salt !== 'generate') {
        reactoryClient.salt = clientConfig.salt;
      }
    } else if (clientConfig.salt && clientConfig.salt !== 'generate') {
      reactoryClient.salt = clientConfig.salt;
      reactoryClient.password = crypto.pbkdf2Sync(
        clientConfig.password,
        clientConfig.salt,
        1000,
        64,
        'sha512'
      ).toString('hex');
    } else {
      await reactoryClient.setPassword(clientConfig.password);
    }
  } else if (clientConfig.salt && clientConfig.salt !== 'generate' && reactoryClient.password) {
    reactoryClient.salt = clientConfig.salt;
  }

  if (typeof reactoryClient.markModified === 'function') {
    reactoryClient.markModified('salt');
    reactoryClient.markModified('password');
  }
};

/**
 * Collections that represent the complete desired state for a client. When a
 * config is applied in reconcile mode and one of these is omitted, the
 * persisted value is cleared rather than left untouched. Routes and menus are
 * handled separately by their synchronizers.
 */
const RECONCILABLE_COLLECTION_FIELDS = [
  "whitelist",
  "applicationRoles",
  "plugins",
  "featureFlags",
  "auth_config",
  "settings",
  "themes",
  "modules",
  "components",
] as const;

/**
 * Options controlling how a client configuration is applied.
 */
export interface IUpsertFromConfigOptions {
  /**
   * Called once the client's routes and menus have been reconciled, with the
   * per-collection counts. The startup path uses it to log the outcome per
   * client at info level; the forced sync returns it to the caller.
   */
  onSynced?: (summary: IClientConfigSyncSummary) => void;
  /**
   * Treat the supplied config as the complete desired state for reconcilable
   * collections (and for routes/menus). When true, a collection omitted from the
   * config is cleared to an empty set instead of being left untouched, so that
   * removals in the source config are honoured.
   *
   * Default: false. This is deliberately opt-in — partial-config callers (e.g.
   * macros that upsert only routes or only menus) must never wipe unrelated
   * fields such as whitelist or plugins.
   */
  reconcile?: boolean;
}

/**
 * Drops empty `_id` objects from the collections a config holds.
 *
 * A collection the config leaves out stays out. The input is assigned over the
 * stored application, so a key with the value `undefined` would erase what is
 * stored: routes added at runtime, or the settings when only routes are updated.
 */
export const sanitizeCollections = (input: Record<string, any>): void => {
  ["auth_config", "settings", "plugins", "themes", "featureFlags"]
    .filter((field) => Array.isArray(input[field]))
    .forEach((field) => {
      input[field] = input[field].map((item: any) => {
        if (!item || typeof item !== "object") return item;
        const copy: any = { ...item };
        if (copy._id && typeof copy._id === "object" && Object.keys(copy._id).length === 0) {
          delete copy._id;
        }
        return copy;
      });
    });
};

/**
 * Apply reconcile semantics to a prepared input object.
 *
 * In reconcile mode an omitted reconcilable collection is the authoritative
 * empty state, so it is explicitly set to [] (rather than left as undefined) to
 * ensure the persisted value is cleared. In non-reconcile mode this is a no-op,
 * which keeps partial-config callers (routes-only / menus-only upserts) safe.
 */
export const applyReconcileDefaults = <T extends Record<string, any>>(
  clientConfig: Partial<Reactory.Models.IReactoryClient>,
  input: T,
  reconcile: boolean
): T => {
  if (!reconcile) return input;

  RECONCILABLE_COLLECTION_FIELDS.forEach((field) => {
    if ((clientConfig as any)[field] === undefined) {
      (input as any)[field] = [];
    }
  });

  return input;
};

/**
 * Builds the backend role catalogue from the activated modules.
 *
 * The module registry imports this model, so it is required lazily: a top-level
 * import would create a cycle that leaves `enabled` unset while the model
 * module is first evaluated.
 */
const resolveRoleCatalogue = (): ReturnType<typeof buildRoleCatalogue> => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const registry = require("@reactory/server-core/modules");
  return buildRoleCatalogue(registry?.enabled ?? []);
};

/**
 * Reconciles a client config's `applicationRoles` against the roles the backend
 * actually provides.
 *
 * Seeding bypasses `SystemService.updateApplicationRoles` (which rejects unknown
 * roles), so the same invariant is enforced here: an application must never be
 * persisted exposing a role that no activated module provides. Unknown roles are
 * dropped and reported at error level, because failing startup over a config
 * typo would take the whole platform down. Admin saves through the API still
 * fail hard.
 */
export const reconcileApplicationRoles = (
  key: string,
  configured: string[] | null | undefined,
): string[] | undefined => {
  if (!Array.isArray(configured)) return undefined;

  const roles = normaliseRoles(configured);
  const unknown = findUnknownRoles(roles, resolveRoleCatalogue());

  if (unknown.length > 0) {
    logger.error(
      `Client ${key} config exposes application roles that no activated module provides: ${unknown.join(
        ", ",
      )}. These roles were not persisted. Declare them on the providing module's ` +
        "`roles` property, or remove them from the client config.",
    );
  }

  return unknown.length === 0 ? roles : roles.filter((role) => !unknown.includes(role));
};

/**
 * Comprehensive upsert operation for client configuration
 * Handles all aspects of client config including routes, menus, components, etc.
 */
const upsertFromConfig = async (
  clientConfig: Partial<Reactory.Models.IReactoryClient>,
  context?: Reactory.Server.IReactoryContext,
  options?: IUpsertFromConfigOptions
): Promise<Reactory.Models.ReactoryClientDocument> => {
  const { key } = clientConfig;
  const { reconcile = false, onSynced } = options || {};
  const startTime = Date.now();
  const telemetry = context ? initializeTelemetry(context) : {};

  logger.info(`Starting comprehensive upsert for client: ${key}`);

  try {
    // Prepare the input data
    const input = { ...clientConfig };
    delete input.menus;
    delete input.password;
    // The stored salt pairs with the stored password hash — assigning the
    // config's placeholder salt (e.g. 'generate') over it breaks
    // validatePassword and locks every client out with 401s.
    delete (input as { salt?: string }).salt;
    delete input.routes; // We'll handle routes separately
    delete (input as { onStartup?: unknown }).onStartup;
    delete (input as { onShutdown?: unknown }).onShutdown;
    // An unset publicKey in config (e.g. env var not provided) must not wipe a
    // previously generated key on the stored document.
    if (isNil((input as { publicKey?: string }).publicKey) || (input as { publicKey?: string }).publicKey === '') {
      delete (input as { publicKey?: string }).publicKey;
    }

    sanitizeCollections(input as Record<string, any>);

    // D5: in reconcile mode an omitted collection means "authoritative empty".
    // Set it to [] so Object.assign below clears the persisted value and the
    // configured (absent) state matches the database exactly.
    applyReconcileDefaults(clientConfig, input as Record<string, any>, reconcile);

    // Keep the persisted role set honest: roles that no activated module
    // provides are dropped here (with an error log) rather than stored.
    const reconciledRoles = reconcileApplicationRoles(
      key,
      (input as { applicationRoles?: string[] }).applicationRoles,
    );
    if (reconciledRoles !== undefined) {
      (input as { applicationRoles?: string[] }).applicationRoles = reconciledRoles;
    }

    // Find existing client
    let reactoryClient: Reactory.Models.ReactoryClientDocument =
      await getReactoryClientModel().findOne({ key }).then();

    const isNewClient = isNil(reactoryClient);

    if (!isNewClient) {
      try {
        logger.debug(`Updating existing client ${reactoryClient.name}`);

        // Update base fields
        Object.assign(reactoryClient, {
          ...input,
          updatedAt: new Date(),
        });

        // Keep the stored credential in sync with the configured secret —
        // setPassword() re-salts and re-hashes as a pair.
        await processClientPasswordAndSalt(reactoryClient, clientConfig);
        ensurePublicKey(reactoryClient, clientConfig);

        // Explicitly mark complex/mixed fields as modified to ensure Mongoose saves them.
        RECONCILABLE_COLLECTION_FIELDS.forEach((field) => {
          if (input[field] !== undefined) reactoryClient.markModified(field);
        });
        reactoryClient.markModified('routes');
        reactoryClient.markModified('menus');

        // Validate before saving
        const validationResult = reactoryClient.validateSync();
        if (validationResult && validationResult.errors) {
          logger.error("Validation errors during update", validationResult.errors);
          throw new ReactoryClientValidationError(
            "Could not validate the client update",
            validationResult
          );
        }

        logger.debug(`ReactoryClient ${reactoryClient.name} base fields updated`);
      } catch (upsertError) {
        logger.error("Error updating existing client record", upsertError);
        if (telemetry.clientUpsertErrorCounter) {
          telemetry.clientUpsertErrorCounter.add(1, {
            clientKey: key,
            operation: "update",
            errorType: "update_failed",
          });
        }
        throw upsertError;
      }
    } else {
      try {
        logger.info(`Creating new client ${clientConfig.name}`);
        //@ts-ignore
        reactoryClient = new (getReactoryClientModel() as any)(input);
        await processClientPasswordAndSalt(reactoryClient, clientConfig);
        ensurePublicKey(reactoryClient, clientConfig);
        const validationResult = reactoryClient.validateSync();
        if (validationResult && validationResult.errors) {
          logger.error("Validation errors during creation", validationResult.errors);
          throw new ReactoryClientValidationError(
            "Could not validate the new client",
            validationResult
          );
        }

        reactoryClient = await reactoryClient.save().then();
        logger.info(`New client ${reactoryClient.name} created successfully`);
      } catch (saveNewError) {
        logger.error("Could not save the new client data", saveNewError);
        if (telemetry.clientUpsertErrorCounter) {
          telemetry.clientUpsertErrorCounter.add(1, {
            clientKey: key,
            operation: "create",
            errorType: "creation_failed",
          });
        }
        throw saveNewError;
      }
    }

    // Synchronize routes
    let routeSyncResult: RouteSyncResult | null = null;
    const shouldSynchronizeRoutes =
      Array.isArray(clientConfig.routes) || reconcile;
    if (shouldSynchronizeRoutes) {
      try {
        routeSyncResult = await synchronizeRoutes(
          reactoryClient,
          (clientConfig.routes || []) as Reactory.Routing.IReactoryRoute[],
          telemetry
        );

        logger.info(
          `Route synchronization completed for ${reactoryClient.name}`,
          routeSyncResult
        );

        if (routeSyncResult.errors.length > 0) {
          logger.warn(
            `${routeSyncResult.errors.length} errors during route synchronization`,
            routeSyncResult.errors
          );
        }
      } catch (routeError) {
        logger.error("Failed to synchronize routes", routeError);
        // Surface the failure so the client is reported as failed rather than
        // silently persisting stale routes.
        throw routeError;
      }
    } else {
      logger.debug(`No routes to synchronize for ${reactoryClient.name}`);
    }

    // Synchronize menus by reconciling against the source configuration so
    // that menus removed from config are deleted rather than left behind.
    const shouldSynchronizeMenus = Array.isArray(clientConfig.menus) || reconcile;
    let menuSyncResult: MenuSyncResult | null = null;
    if (shouldSynchronizeMenus) {
      const menuSync = await synchronizeMenus(
        reactoryClient,
        (clientConfig.menus || []) as Reactory.UX.IReactoryMenuConfig[],
        telemetry
      );
      menuSyncResult = menuSync.result;

      //@ts-ignore
      reactoryClient.menus = menuSync.refs;
      if (typeof reactoryClient.markModified === "function") {
        reactoryClient.markModified("menus");
      }

      if (menuSync.result.errors.length > 0) {
        logger.warn(
          `${menuSync.result.errors.length} errors during menu synchronization`,
          menuSync.result.errors
        );
      }
    } else {
      logger.debug(`No menus to synchronize for ${reactoryClient.name}`);
    }

    // Report what the reconciliation did before the document is saved, so a
    // caller that logs the outcome does so even when the save below fails.
    if (typeof onSynced === "function") {
      try {
        onSynced(
          buildClientConfigSyncSummary(
            key,
            reactoryClient._id ? reactoryClient._id.toString() : null,
            routeSyncResult,
            menuSyncResult
          )
        );
      } catch (reportError) {
        logger.warn(`Client configuration sync reporter failed for ${key}`, reportError);
      }
    }

    // Save the final document with all updates
    reactoryClient = await reactoryClient.save().then();

    const duration = (Date.now() - startTime) / 1000;

    logger.info(
      `Comprehensive upsert completed for ${reactoryClient.name} in ${duration.toFixed(2)}s`
    );

    if (telemetry.clientUpsertCounter) {
      telemetry.clientUpsertCounter.add(1, {
        clientKey: key,
        operation: isNewClient ? "create" : "update",
        success: "true",
      });
    }

    if (telemetry.clientUpsertDuration) {
      telemetry.clientUpsertDuration.record(duration, {
        clientKey: key,
        operation: isNewClient ? "create" : "update",
      });
    }

    return reactoryClient;
  } catch (error) {
    const duration = (Date.now() - startTime) / 1000;
    logger.error(
      `Comprehensive upsert failed for ${key} after ${duration.toFixed(2)}s`,
      error
    );

    if (telemetry.clientUpsertErrorCounter) {
      telemetry.clientUpsertErrorCounter.add(1, {
        clientKey: key,
        operation: "upsert",
        errorType: "general_failure",
      });
    }

    throw error;
  }
};

interface IClientConfigStartupResult {
  clientsLoaded: any[];
  clientsFailed: any[];
  /** Set when this instance could not take the startup lock and deferred the work. */
  startupDeferred?: boolean;
}

/**
 * Handles a startup that could not take the client configuration lock: says who
 * holds it and until when, schedules a retry while the retry policy allows, and
 * — once the attempts are used up — tells the operator how to reconcile by hand
 * rather than leaving the boot silently short of its configuration.
 *
 * Severity reflects what the operator has to do:
 *   - retry explicitly disabled (attempts = 0): info, nothing is wrong;
 *   - lock held by a live holder that still renews its lease (a non-master pod
 *     in a multi-pod deployment): warn on the first deferral, then info;
 *   - lock held by a lease nobody is renewing: error, naming the forced sync.
 */
const deferClientConfigurationStartup = async (
  context: Reactory.Server.IReactoryContext,
  attempt: number
): Promise<IClientConfigStartupResult> => {
  const { attempts, delayMs } = resolveClientConfigStartupRetryPolicy();
  const holder = await inspectMasterLock(CLIENT_CONFIGURATION_LOCK);
  const holderText = holder
    ? `held by ${holder.ownerId}${
        holder.expiresAt ? ` until ${new Date(holder.expiresAt).toISOString()}` : ""
      }`
    : "held by another instance";
  // A lease that is still in the future is being renewed by its holder, i.e.
  // there is a live master instance; a lease in the past means it is orphaned.
  const holderStillRenewing = Boolean(
    holder?.expiresAt && new Date(holder.expiresAt).getTime() > Date.now()
  );

  if (attempts === 0) {
    logger.info(
      `Client configuration startup lock is ${holderText}; client configuration (routes, menus, settings) ` +
        "was NOT reconciled by this instance. The retry is disabled " +
        "(REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS=0), so this instance will not try again."
    );

    return { clientsLoaded: [], clientsFailed: [], startupDeferred: true };
  }

  if (attempt >= attempts) {
    const summary =
      `Client configuration startup lock is ${holderText} and all ${attempts} retries are used up. ` +
      "Client configuration (routes, menus, settings) was NOT reconciled against the database by this instance.";

    if (holderStillRenewing) {
      // A live peer holds the lease and keeps renewing it: this is a normal
      // non-master instance, not a fault. Report it, do not alert on it.
      logger.info(
        `${summary} The lease is still being renewed, so another instance is the master — ` +
          "expected when more than one instance runs. If that instance is not reconciling the " +
          "configuration, run the ReactoryClientSyncConfig(clientKey) ADMIN mutation."
      );
    } else {
      logger.error(
        `${summary} No instance is renewing the lease. ` +
          "Reconcile it by hand with the ReactoryClientSyncConfig(clientKey) ADMIN mutation, " +
          "or restart once the lock lease has expired."
      );
    }

    return { clientsLoaded: [], clientsFailed: [], startupDeferred: true };
  }

  if (attempt === 0) {
    logger.warn(
      `Client configuration startup lock is ${holderText}; client configuration (routes, menus, settings) ` +
        `was NOT reconciled by this instance. Retrying in ${delayMs}ms (attempt ${attempt + 1} of ${attempts}).`
    );
  } else {
    logger.debug(
      `Client configuration startup lock is ${holderText}; retry ${attempt + 1} of ${attempts} in ${delayMs}ms.`
    );
  }

  scheduleClientConfigurationRetry(context, attempt + 1, delayMs);

  return { clientsLoaded: [], clientsFailed: [], startupDeferred: true };
};

/**
 * Re-runs onStartup after a delay. The timer is unref'd, so a pending retry can
 * never keep the process alive, and its handle is kept so that onShutdown (or a
 * newer retry) can cancel it: a retry must not fire into a process that is
 * shutting down and closing its mongoose connection.
 */
const scheduleClientConfigurationRetry = (
  context: Reactory.Server.IReactoryContext,
  attempt: number,
  delayMs: number
) => {
  cancelClientConfigurationRetry();

  const timer = setTimeout(() => {
    clientConfigurationRetryTimer = null;
    void onStartup(context, { attempt }).catch((retryError) => {
      logger.error(
        `Deferred client configuration startup (attempt ${attempt}) failed`,
        retryError
      );
    });
  }, delayMs);

  clientConfigurationRetryTimer = timer;

  if (typeof timer.unref === "function") {
    timer.unref();
  }
};

/** Cancels a pending startup retry (shutdown, or a newer retry being scheduled). */
const cancelClientConfigurationRetry = (): boolean => {
  if (!clientConfigurationRetryTimer) {
    return false;
  }

  clearTimeout(clientConfigurationRetryTimer);
  clientConfigurationRetryTimer = null;
  return true;
};

const onStartup = async (
  context: Reactory.Server.IReactoryContext,
  startupOptions: { attempt?: number } = {}
) => {
  const attempt = startupOptions.attempt ?? 0;

  if (clientConfigurationMasterLock?.isActive) {
    context.state.isClientConfigurationMaster = true;
    logger.warn("Client configuration startup has already acquired the master lock");
    return { clientsLoaded: [], clientsFailed: [] };
  }

  const masterLock = await acquireMasterLock(CLIENT_CONFIGURATION_LOCK, {
    leaseDurationMs: Number.parseInt(
      process.env.REACTORY_CLIENT_CONFIGURATION_LOCK_TTL_MS || "300000",
      10
    ),
  });

  if (!masterLock) {
    context.state.isClientConfigurationMaster = false;
    return deferClientConfigurationStartup(context, attempt);
  }

  clientConfigurationMasterLock = masterLock;
  context.state.isClientConfigurationMaster = true;
  const startupStartTime = Date.now();
  const telemetry = initializeTelemetry(context);

  logger.info(
    attempt === 0
      ? "Starting client configuration startup process"
      : `Starting client configuration startup retry ${attempt} of ${resolveClientConfigStartupRetryPolicy().attempts}`
  );

  const userService = context.getService<Reactory.Service.IReactoryUserService>(
    "core.UserService@1.0.0"
  );

  /**
   * Load users for a client configuration
   * Returns an array of created users
   */
  const loadUsers = async (
    usersToLoad: Reactory.Server.IStaticallyLoadedUser[],
    partner: Reactory.Models.IReactoryClientDocument,
    telemetry: ClientConfigTelemetry
  ) => {
    const results = [];
    const errors = [];

    logger.info(`Loading ${usersToLoad.length} users for ${partner.name}`);

    for (const userOptions of usersToLoad) {
      const {
        email,
        firstName,
        lastName,
        username,
        password,
        roles,
        authProviders,
        organization,
        businessUnit,
        teams,
      } = userOptions;

      if (isNil(email) || isNil(firstName) || isNil(lastName)) {
        logger.warn(`User ${email} is missing required fields, skipping...`);
        errors.push({ email, error: "Missing required fields" });
        if (telemetry.userCreationErrorCounter) {
          telemetry.userCreationErrorCounter.add(1, {
            clientKey: partner.key,
            errorType: "missing_fields",
          });
        }
        continue;
      }

      try {
        let organizationDocument: Reactory.Models.IOrganizationDocument | null =
          null;
        let businessUnitDocument: Reactory.Models.IBusinessUnitDocument | null =
          null;
        let teamDocuments: Reactory.Models.ITeamDocument[] = [];
        const orgService = context.getService<OrganizationService>(
          "core.OrganizationService@1.0.0"
        );

        // check the type of the organization and then load / create it if it does not exist
        if (organization) {
          if (typeof organization === "string") {
            // check if it is a valid ObjectId
            if (ObjectId.isValid(organization) === true) {
              // assume it's an ObjectId
              organizationDocument = await orgService.get(organization);
            }
            // assume it's an organization name
            const org = await orgService.findWithName(organization);
            if (org) {
              organizationDocument = org;
            } else {
              organizationDocument = await orgService.create(organization);
            }
          } else if (
            typeof organization === "object" &&
            !("_id" in organization)
          ) {
            // assume it's an object with a name property
            const org = await orgService.findWithName(
              (organization as Reactory.Models.IOrganization).name
            );
            if (org) {
              organizationDocument = org;
            } else {
              organizationDocument = await orgService.create(
                (organization as Reactory.Models.IOrganization).name
              );
            }
          }
        }

        // check the type of the businessUnit and then load / create it if it does not exist
        // we use the organization service to load the business unit
        if (businessUnit) {
          if (typeof businessUnit === "string") {
            // check if it is a valid ObjectId
            if (ObjectId.isValid(businessUnit)) {
              // assume it's an ObjectId
              businessUnitDocument = await orgService.findBusinessUnit(
                organizationDocument._id,
                businessUnit
              );
            } else {
              // assume it's a name
              const bu = await orgService.findBusinessUnit(
                organizationDocument._id,
                businessUnit
              );
              if (bu) {
                businessUnitDocument = bu;
              } else {
                businessUnitDocument = await orgService.createBusinessUnit(
                  organizationDocument._id,
                  businessUnit,
                  context
                );
              }
            }
          } else if (
            typeof businessUnit === "object" &&
            !("_id" in businessUnit)
          ) {
            // assume it's an object with a name property
            const bu = await orgService.findBusinessUnit(
              organizationDocument._id,
              (businessUnit as unknown as Reactory.Models.IBusinessUnit).name
            );
            if (bu) {
              businessUnitDocument = bu;
            } else {
              businessUnitDocument = await orgService.createBusinessUnit(
                organizationDocument._id,
                (businessUnit as unknown as Reactory.Models.IBusinessUnit).name,
                context
              );
            }
          }
        }

        // check the type of the teams and then load / create them if they do not exist
        if (teams && Array.isArray(teams) && teams.length > 0) {
          for (const team of teams) {
            if (typeof team === "string") {
              // check if it is a valid ObjectId
              if (ObjectId.isValid(team)) {
                // assume it's an ObjectId
                const teamDoc = await orgService.findTeam(
                  organizationDocument._id,
                  team
                );
                if (teamDoc) {
                  teamDocuments.push(teamDoc);
                  if (!organizationDocument.teams)
                    organizationDocument.teams = [];
                  // check if the team document has it in the teams array
                  const teamsArray = organizationDocument.teams as any[];
                  const hasTeam = teamsArray.includes(teamDoc._id);
                  if (!hasTeam) {
                    teamsArray.push(teamDoc._id);
                    await organizationDocument.save();
                  }
                }
              } else {
                // assume it's a name
                const teamDoc = await orgService.findTeam(
                  organizationDocument._id,
                  team
                );
                if (teamDoc) {
                  teamDocuments.push(teamDoc);
                } else {
                  const newTeam = await orgService.createTeam(
                    organizationDocument._id,
                    team,
                    context
                  );
                  teamDocuments.push(newTeam);
                }
              }
            } else if (typeof team === "object" && !("_id" in team)) {
              // assume it's an object with a name property
              const teamName = (team as any).name;
              const teamDoc = await orgService.findTeam(
                organizationDocument._id,
                teamName
              );
              if (teamDoc) {
                teamDocuments.push(teamDoc);
              } else {
                const newTeam = await orgService.createTeam(
                  organizationDocument._id,
                  teamName,
                  context
                );
                teamDocuments.push(newTeam);
              }
            }
          }
        }

        const createdUser = await userService.createUser(
          {
            firstName,
            lastName,
            email,
            roles,
            username: username,
            password: password,
            organization: organizationDocument,
          },
          organizationDocument,
          businessUnitDocument,
          teamDocuments,
          partner // this is the reactory client document
        );

        results.push(createdUser);

        if (telemetry.userCreationCounter) {
          // No user label: a per-user label adds a series for every user, and an email address does not belong in metrics
          telemetry.userCreationCounter.add(1, {
            clientKey: partner.key,
          });
        }
      } catch (userError) {
        logger.error(`Failed to create user ${email}`, userError);
        errors.push({ email, error: userError });
        if (telemetry.userCreationErrorCounter) {
          telemetry.userCreationErrorCounter.add(1, {
            clientKey: partner.key,
            errorType: "creation_failed",
          });
        }
      }
    }

    if (errors.length > 0) {
      logger.warn(
        `${errors.length} user creation errors for ${partner.name}`,
        errors
      );
    }

    return results;
  };

  /**
   * Install/update components for a client
   */
  const installComponents = async (
    componentsArray: any[],
    clientKey: string,
    telemetry: ClientConfigTelemetry
  ) => {
    const startTime = Date.now();
    logger.info(`Installing ${componentsArray.length} components into reactory`);

    try {
      const reactoryComponents = [];
      const errors = [];

      for (const component of componentsArray) {
        try {
          const newComponentDef = {
            ...component,
            createdAt: new Date(),
            updatedAt: new Date(),
          };

          if (newComponentDef.author) {
            newComponentDef.author = await User.findOne({
              email: component.author,
            }); // eslint-disable-line
          }

          logger.debug(
            `Installing component ${component.nameSpace}.${component.name}@${component.version}`
          );
          const { name, version, nameSpace } = component;

          let componentObject = await ClientComponent.findOne({
            name,
            version,
            nameSpace,
          }).exec();

          if (isNil(componentObject)) {
            componentObject = await new (ClientComponent as any)({
              ...newComponentDef,
            }).save();
            logger.debug(`Component ${nameSpace}.${name}@${version} created`);
          } else {
            [
              "title",
              "author",
              "labels",
              "uri",
              "roles",
              "arguments",
              "resources",
            ].forEach((p) => {
              //@ts-ignore
              componentObject[p] = newComponentDef[p];
              return 0;
            });

            //@ts-ignore
            componentObject.updatedAt = new Date();

            //@ts-ignore
            await componentObject.save();
            logger.debug(`Component ${nameSpace}.${name}@${version} updated`);
          }

          reactoryComponents.push(componentObject);

          if (telemetry.componentInstallCounter) {
            telemetry.componentInstallCounter.add(1, {
              clientKey,
              componentFqn: `${nameSpace}.${name}@${version}`,
              operation: isNil(componentObject) ? "create" : "update",
            });
          }
        } catch (componentError) {
          logger.error(
            `Error installing component ${component.nameSpace}.${component.name}@${component.version}`,
            componentError
          );
          errors.push({ component, error: componentError });
        }
      }

      const duration = (Date.now() - startTime) / 1000;
      logger.info(
        `Installed (${reactoryComponents.length}) components in ${duration.toFixed(2)}s`
      );

      if (telemetry.componentInstallDuration) {
        telemetry.componentInstallDuration.record(duration, {
          clientKey,
          componentCount: componentsArray.length.toString(),
        });
      }

      if (errors.length > 0) {
        logger.warn(`${errors.length} component installation errors`, errors);
      }

      return reactoryComponents;
    } catch (e) {
      logger.error(`Error while loading components ${e.message}`, e);
      return [];
    }
  };

  try {
    const clientsLoaded = [];
    const clientsFailed = [];

    logger.info(`Processing ${clients.length} client configurations`);

    // A retry (a later attempt after the lock was held) reconciles the
    // configuration only. Component install and user seeding already ran, or
    // belong to the instance that holds the lock, and repeating them minutes
    // after boot is both expensive and a surprise. The component ids already
    // stored on the document are carried forward, so the reconcile cannot clear
    // them.
    const isRetry = attempt > 0;

    for (const clientConfig of clients) {
      const clientStartTime = Date.now();
      logger.info(`Configuring client ${clientConfig.name} (${clientConfig.key})`);

      try {
        let componentRefs: any[] = [];

        if (isRetry) {
          const existing = await getReactoryClientModel()
            .findOne({ key: clientConfig.key }, { components: 1 })
            .lean();
          componentRefs = Array.isArray((existing as any)?.components)
            ? (existing as any).components
            : [];
        } else if (clientConfig.components && clientConfig.components!.length > 0) {
          const installed = await installComponents(
            clientConfig.components,
            clientConfig.key,
            telemetry
          ).then();
          logger.info(
            `Installed (${installed.length}) components for client ${clientConfig.name}`
          );
          componentRefs = installed.map((c: any) => c._id);
        }

        // Prepare client data with components
        const clientDataWithComponents = {
          ...clientConfig,
          components: componentRefs,
        };

        // Use the comprehensive upsert function. The seeded config is treated
        // as the complete desired state so removals (routes, menus, whitelist,
        // etc.) are reconciled against the database.
        let reactoryClient = await upsertFromConfig(
          clientDataWithComponents,
          context,
          {
            reconcile: true,
            // Log what the route/menu reconciliation did, per client, at info
            // level: an operator restarting the server has to be able to see
            // that the configured routes reached the database.
            onSynced: (summary: IClientConfigSyncSummary) =>
              logClientConfigSyncSummary("startup", summary),
          }
        );

        // Set password if provided
        if (clientConfig.password && reactoryClient._id) {
          await processClientPasswordAndSalt(reactoryClient, clientConfig);
          await reactoryClient.save();
        }

        // Load users if present
        if (
          isRetry === false &&
          Array.isArray(clientConfig.users) === true &&
          clientConfig.users.length > 0
        ) {
          logger.info(
            `Loading (${clientConfig.users.length}) default users for ${reactoryClient.name}`
          );
          const defaultUsers = await loadUsers(
            clientConfig.users || [],
            reactoryClient as any,
            telemetry
          );
          logger.info(
            `Loaded (${defaultUsers.length}) default users for ${reactoryClient.name}`
          );
        }

        if (isRetry === false && typeof clientConfig.onStartup === "function") {
          await clientConfig.onStartup(context, reactoryClient);
        }

        if (isRetry === false && typeof clientConfig.onShutdown === "function") {
          clientLifecycleHooks.set(clientConfig.key, {
            config: clientConfig,
            client: reactoryClient,
          });
        }

        const clientDuration = (Date.now() - clientStartTime) / 1000;
        logger.info(
          `Client ${reactoryClient.name} configured successfully in ${clientDuration.toFixed(2)}s`
        );

        clientsLoaded.push(reactoryClient);
      } catch (clientError) {
        logger.error(`Failed to configure client ${clientConfig.name}`, clientError);
        clientsFailed.push({ clientConfig, error: clientError });

        if (telemetry.clientUpsertErrorCounter) {
          telemetry.clientUpsertErrorCounter.add(1, {
            clientKey: clientConfig.key,
            operation: "startup",
            errorType: "configuration_failed",
          });
        }
      }
    }

    // Reconcile orphaned menus: remove menu documents whose owning client no
    // longer exists (e.g. client renamed or removed from the enabled set).
    try {
      const knownClientIds = (
        await getReactoryClientModel().find({}, { _id: 1 }).lean()
      ).map((c: any) => c._id);
      const orphaned = await Menu.deleteMany({ client: { $nin: knownClientIds } });
      if (((orphaned as any)?.deletedCount ?? 0) > 0) {
        logger.warn(
          `Removed ${(orphaned as any).deletedCount} orphaned menu document(s) with no owning client`
        );
      }
    } catch (orphanError) {
      logger.error("Failed to clean up orphaned menus", orphanError);
    }

    const totalDuration = (Date.now() - startupStartTime) / 1000;
    logger.info(
      `Client startup process completed in ${totalDuration.toFixed(2)}s: ` +
        `${clientsLoaded.length} succeeded, ${clientsFailed.length} failed`
    );

    if (clientsFailed.length > 0) {
      logger.error("Failed client configurations:", clientsFailed);
    }

    return {
      clientsLoaded,
      clientsFailed,
    };
  } catch (ex) {
    logger.error("Critical error during client startup process", ex);
    return {
      clientsLoaded: [],
      clientsFailed: [],
    };
  }
};

const onShutdown = async (context: Reactory.Server.IReactoryContext) => {
  // A pending startup retry must not fire into a process that is shutting down
  // (mongoose may already be closing). The handle is kept so the timer can be
  // cancelled here.
  if (cancelClientConfigurationRetry()) {
    logger.info(
      "Cancelled the pending client configuration startup retry: the server is shutting down"
    );
  }

  const lock = clientConfigurationMasterLock;
  if (!lock) {
    logger.info(
      "Client configuration startup lock is not held by this instance; nothing to release"
    );
    return;
  }

  clientConfigurationMasterLock = null;

  // Release the lock BEFORE awaiting the per-client shutdown hooks. The lock is
  // what the next boot needs in order to reconcile at startup, and the hooks
  // (or anything else stopServer awaits later) can be slow or be cut short by a
  // dev watcher — a lease left behind makes the next boot skip the whole client
  // configuration for its entire TTL (REACTORY-302016408).
  try {
    await lock.release();
  } catch (releaseError) {
    logger.error(
      "Could not release the client configuration startup lock",
      releaseError
    );
  }

  try {
    const hooks = [...clientLifecycleHooks.values()].reverse();
    for (const { config, client } of hooks) {
      if (typeof config.onShutdown !== "function") {
        continue;
      }

      try {
        await config.onShutdown(context, client);
      } catch (error) {
        logger.error(`Client shutdown hook failed for ${config.key}`, error);
      }
    }
  } finally {
    clientLifecycleHooks.clear();
  }
};

/**
 * Reconciles one client's configuration from the source config into the
 * database without waiting for a restart, and without taking the startup lock.
 *
 * This is the documented replacement for adding routes one by one with
 * ReactoryClientAddRoute when a boot could not reconcile them (for example
 * because a crashed instance still held the client configuration startup lock).
 * Routes and menus are reconciled exactly as at startup: routes added to the
 * config are inserted, changed ones updated and routes that left the config
 * removed (runtime-added routes are kept). The remaining collections are applied
 * from the config but never cleared, so a forced sync cannot wipe components,
 * whitelist, plugins or settings that the config does not mention.
 *
 * Exposed to operators as the ADMIN mutation `ReactoryClientSyncConfig`.
 */
export const syncClientConfig = async (
  clientKey: string,
  context?: Reactory.Server.IReactoryContext
): Promise<IClientConfigSyncSummary> => {
  const sourceConfig = (clients as any[]).find((client) => client?.key === clientKey);

  if (!sourceConfig) {
    throw new Error(
      `No client configuration found for key '${clientKey}'. ` +
        "Add the client to the enabled client configs and restart, or check the key."
    );
  }

  // components/users are resolved by the startup path (installComponents /
  // loadUsers) — passing the raw config values would write component
  // definitions into the component id array.
  const { components: _components, users: _users, ...config } = sourceConfig as any;

  let summary: IClientConfigSyncSummary | null = null;

  const client = await upsertFromConfig(config, context, {
    reconcile: false,
    onSynced: (syncSummary: IClientConfigSyncSummary) => {
      summary = syncSummary;
    },
  });

  const resolved =
    summary ??
    buildClientConfigSyncSummary(
      clientKey,
      client?._id ? client._id.toString() : null,
      null,
      null
    );

  logClientConfigSyncSummary("forced", resolved);

  return resolved;
};

export default {
  onStartup,
  onShutdown,
  upsertFromConfig,
  syncClientConfig,
};
