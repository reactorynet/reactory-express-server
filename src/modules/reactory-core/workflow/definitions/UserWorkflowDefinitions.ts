/**
 * User-owned workflow definitions in the runner (WP-31).
 *
 * The definition store (`WorkflowDefinitionStore`) is the source of truth for
 * user-owned workflows. This class keeps one server's registry in step with
 * it:
 *
 * - **At start** the runner calls `loadAtStart()` after the catalog scan and
 *   before the engine host starts, so a persisted run of a user-owned
 *   definition resumes against a registered definition. Every published, not
 *   disabled, not deleted version is checked (`validateUserWorkflowDefinition`)
 *   and registered. It is built `restricted`, unless the stored version
 *   carries a complete promotion record for its own content (WP-34,
 *   `promotion.ts`); then it is built `trusted`, and checked with the
 *   findings a promotion lifts left out. Every server reads the record from
 *   the store, so every server builds the same version with the same tier.
 * - **On this server** the package that publishes (WP-32) calls
 *   `registerPublished(record)` with the version the store returned, and
 *   `refreshWorkflow(nameSpace, name)` after a disable, enable, delete or
 *   access change. Both take effect at once on the server that handled the
 *   request.
 * - **On every other server** a periodic pass (`sync()`, every
 *   `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS`, 30 s by default) reads
 *   what changed in the store since its last pass, the way the schedule
 *   store's sync does: an incremental pass re-reads two minutes behind the
 *   newest change it has seen, to tolerate clock differences between
 *   servers, and every tenth pass (and the first) is a full pass.
 *
 * The engine cannot remove or replace a registered definition. A version that
 * is disabled or deleted after registration keeps its registry entry, marked
 * `retired`: the workflow service then answers for it as for an unknown
 * workflow, and the runner refuses to start it. Runs already in flight finish.
 * A retired version that is enabled again is un-marked.
 *
 * A version that fails a check is not registered. The reason is logged and
 * kept (`getRejection`, `listRejections`) so a later package can show it to
 * the owner. Every server checks the same document with the same code, so
 * every server holds the same record.
 */
import fs from 'fs';
import path from 'path';
import logger from '../../../../logging';
import type { IWorkflow } from '../WorkflowRunner/WorkflowRunner';
import type { IWorkflowAccess } from '../access/types';
import type { YamlWorkflowDefinition } from '../YamlFlow/types/WorkflowDefinition';
import {
  WorkflowDefinitionStore,
  type WorkflowDefinitionRecord,
  type WorkflowDefinitionStoreOptions,
} from './WorkflowDefinitionStore';
import {
  isRetiredWorkflowEntry,
  isUserOwnedWorkflowEntry,
  type UserWorkflowRetirementReason,
} from './userWorkflowEntry';
import { promotionRecordProblems, verifiedPromotionOf, type IVerifiedPromotion } from './promotion';
import {
  USER_WORKFLOW_PROBLEM_CODES,
  validateUserWorkflowDefinition,
  type IUserWorkflowProblem,
  type UserWorkflowStepLookup,
} from './userWorkflowValidation';
import { isUserWorkflowNamespace } from './reservedUserNamespace';

/* ------------------------------------------------------------------------- */
/* Settings                                                                  */
/* ------------------------------------------------------------------------- */

/** Default time between two sync passes. */
export const DEFAULT_DEFINITION_SYNC_INTERVAL_MS = 30_000;

/**
 * Each incremental pass re-reads this far behind the newest change it has
 * seen. Changes are stamped with the writing server's clock, so this is how
 * much clock difference between servers the incremental pass tolerates; the
 * full pass catches anything older.
 */
export const DEFINITION_SYNC_OVERLAP_MS = 120_000;

/** Every this many passes, the sync reads every runnable version instead of only recent changes. */
export const DEFINITION_SYNC_FULL_PASS_EVERY = 10;

/** The environment variable that sets the sync interval. */
export const DEFINITION_SYNC_INTERVAL_ENV = 'REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS';

/**
 * Milliseconds between sync passes, from `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS`.
 * `0` turns the periodic pass off (definitions are still loaded at start and
 * registered on the server that publishes them). A missing, non-numeric or
 * negative value means the default.
 */
export function definitionSyncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[DEFINITION_SYNC_INTERVAL_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_DEFINITION_SYNC_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_DEFINITION_SYNC_INTERVAL_MS;
  return Math.floor(value);
}

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

/** What the class needs from the runner. */
export interface IUserDefinitionRunner {
  /** The registry. The entries are the runner's own objects. */
  getRegisteredWorkflows(): IWorkflow[];
  /** Add an entry and register it with the engine host. Throws when it cannot be built. */
  registerWorkflow(workflow: IWorkflow): void;
  /** The step registry the validators check step types against. */
  getStepRegistry(): UserWorkflowStepLookup;
}

export interface UserWorkflowDefinitionsOptions {
  /** The definition model. Defaults to `WorkflowDefinition`. */
  model?: WorkflowDefinitionStoreOptions['model'];
  /** Defaults to `REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS`. */
  syncIntervalMs?: number;
  /** Clock for the store and for retirement times. */
  now?: () => Date;
  /**
   * The catalog folder whose namespace folders are reserved. Defaults to
   * `$REACTORY_DATA/workflows/catalog`; null reads no folder.
   */
  catalogRoot?: string | null;
}

export type UserDefinitionChange =
  /** Newly registered with the engine. */
  | 'registered'
  /** Already registered; its owner, client or sharing settings were refreshed. */
  | 'updated'
  /** Marked as disabled or deleted. */
  | 'retired'
  /** A retired version was enabled again. */
  | 'restored'
  /** Not registered: a check failed. */
  | 'rejected'
  | 'unchanged';

/** A version that was not registered, and why. */
export interface IUserWorkflowRejection {
  /** `nameSpace.name@version`. */
  id: string;
  definitionId: string;
  nameSpace: string;
  name: string;
  version: string;
  ownerId: string;
  clientId: string;
  /** The document's `updatedAt` that was checked. */
  definitionUpdatedAt: Date | null;
  /** When this server checked it. */
  at: Date;
  problems: IUserWorkflowProblem[];
}

export interface IUserDefinitionSyncResult {
  full: boolean;
  registered: string[];
  updated: string[];
  retired: string[];
  restored: string[];
  rejected: string[];
}

export interface IUserDefinitionApplyResult {
  id: string;
  change: UserDefinitionChange;
  /** Present when the change is `rejected`. */
  problems?: IUserWorkflowProblem[];
  /** True when a rejection was already recorded for this exact document. */
  cached?: boolean;
}

/** The store cannot be read: no database connection. */
export class UserDefinitionsUnavailableError extends Error {
  constructor() {
    super('The workflow definition store is not connected');
    this.name = 'UserDefinitionsUnavailableError';
  }
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const hex = (value: unknown): string => (value === undefined || value === null ? '' : String(value).toLowerCase());

const engineIdOf = (record: Pick<WorkflowDefinitionRecord, 'nameSpace' | 'name' | 'version'>): string =>
  `${record.nameSpace}.${record.name}@${record.version}`;

const entryId = (entry: Pick<IWorkflow, 'nameSpace' | 'name' | 'version'>): string =>
  `${entry.nameSpace}.${entry.name}@${entry.version}`;

const timeOf = (value: unknown): number | null => {
  if (value === undefined || value === null) return null;
  const time = new Date(value as any).getTime();
  return Number.isFinite(time) ? time : null;
};

const isRunnable = (record: WorkflowDefinitionRecord): boolean =>
  record.status === 'published' && !record.deletedAt;

const retirementReason = (record: WorkflowDefinitionRecord): UserWorkflowRetirementReason =>
  (record.deletedAt ? 'deleted' : 'disabled');

/** The sharing settings as stored, with the owner and client forced from the document. */
const accessOf = (record: WorkflowDefinitionRecord): IWorkflowAccess => {
  const stored: Partial<IWorkflowAccess> = record.access && typeof record.access === 'object' ? record.access as any : {};
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => String(item)) : []);
  return {
    ownerId: hex(record.ownerId),
    clients: [String(record.clientKey)],
    visibility: stored.visibility === 'shared' ? 'shared' : 'private',
    roles: list(stored.roles),
    organizations: list(stored.organizations),
    businessUnits: list(stored.businessUnits),
    users: list(stored.users),
    teams: list(stored.teams),
  };
};

/** Whether an entry already carries these owner, client and sharing fields. */
const sameOwnership = (entry: Partial<IWorkflow>, fields: Partial<IWorkflow>): boolean =>
  JSON.stringify([entry.ownerId, entry.clientId, entry.clientKey, entry.access])
  === JSON.stringify([fields.ownerId, fields.clientId, fields.clientKey, fields.access]);

const messageOf = (error: unknown): string =>
  ((error as Error)?.message ? String((error as Error).message) : String(error));

/* ------------------------------------------------------------------------- */
/* Class                                                                     */
/* ------------------------------------------------------------------------- */

export class UserWorkflowDefinitions {
  private readonly runner: IUserDefinitionRunner;
  private readonly store: WorkflowDefinitionStore;
  private readonly syncIntervalMs: number;
  private readonly now: () => Date;
  private readonly catalogRoot: string | null;

  private readonly rejections = new Map<string, IUserWorkflowRejection>();
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<IUserDefinitionSyncResult> | null = null;
  /** Newest change seen in the store. */
  private syncWatermark: Date | null = null;
  /** Whether a full pass has succeeded. */
  private loaded = false;
  private syncPasses = 0;
  private running = false;

  constructor(runner: IUserDefinitionRunner, options: UserWorkflowDefinitionsOptions = {}) {
    this.runner = runner;
    this.now = options.now || (() => new Date());
    this.syncIntervalMs = options.syncIntervalMs ?? definitionSyncIntervalMs();
    this.catalogRoot = options.catalogRoot !== undefined
      ? options.catalogRoot
      : (process.env.REACTORY_DATA ? path.join(process.env.REACTORY_DATA, 'workflows', 'catalog') : null);
    this.store = new WorkflowDefinitionStore({
      model: options.model,
      now: this.now,
      reservedNamespaces: () => this.reservedNamespaces(),
    });
  }

  /* ----------------------------- lifecycle ------------------------------- */

  /**
   * Load every runnable version. Called once at start, before the engine
   * host starts. A store that cannot be read is logged and does not stop the
   * runner; the periodic pass keeps trying.
   */
  async loadAtStart(): Promise<IUserDefinitionSyncResult | null> {
    try {
      return await this.sync({ full: true });
    } catch (error) {
      logger.warn(`User-owned workflow definitions not loaded at start; the sync pass will retry (${messageOf(error)})`);
      return null;
    }
  }

  /** Start the periodic sync pass. Does nothing when the interval is 0. */
  start(): void {
    this.running = true;
    this.scheduleNextSync();
  }

  /** Stop the periodic sync pass. */
  stop(): void {
    this.running = false;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
  }

  getSyncIntervalMs(): number {
    return this.syncIntervalMs;
  }

  /* ----------------------------- for WP-32 ------------------------------- */

  /**
   * The store, with this runner's reserved namespaces. The service that saves
   * and publishes definitions should use this one.
   */
  getStore(): WorkflowDefinitionStore {
    return this.store;
  }

  /**
   * Register a version the store has just published, on this server, now.
   * Call it with `publish(...).definition`. Other servers pick it up on their
   * next sync pass. Idempotent.
   */
  async registerPublished(record: WorkflowDefinitionRecord): Promise<IUserDefinitionApplyResult> {
    return this.apply(record);
  }

  /**
   * Re-read every version of one workflow from the store and apply it, on
   * this server, now: after a disable, enable, delete or access change.
   */
  async refreshWorkflow(nameSpace: string, name: string): Promise<IUserDefinitionApplyResult[]> {
    this.assertAvailable();
    const versions = await this.store.listVersions(nameSpace, name);
    const results: IUserDefinitionApplyResult[] = [];
    for (const record of versions) results.push(await this.apply(record));
    return results;
  }

  /** The step registry the checks read trust and secret acceptance from. */
  getStepRegistry(): UserWorkflowStepLookup {
    return this.runner.getStepRegistry();
  }

  /** The published version the registry entry was built from, or null when it is no longer published. */
  async readPublished(nameSpace: string, name: string, version: string): Promise<WorkflowDefinitionRecord | null> {
    this.assertAvailable();
    return this.store.getByName(nameSpace, name, version);
  }

  /** Why a version was not registered on this server, or null. */
  getRejection(nameSpace: string, name: string, version: string): IUserWorkflowRejection | null {
    return this.rejections.get(`${nameSpace}.${name}@${version}`) || null;
  }

  /** The versions that were not registered, for one owner or all. */
  listRejections(filter: { ownerId?: string; nameSpace?: string; name?: string } = {}): IUserWorkflowRejection[] {
    return [...this.rejections.values()].filter((rejection) =>
      (filter.ownerId === undefined || rejection.ownerId === hex(filter.ownerId))
      && (filter.nameSpace === undefined || rejection.nameSpace === filter.nameSpace)
      && (filter.name === undefined || rejection.name === filter.name));
  }

  /**
   * Namespaces users may not write to: every namespace of a platform entry in
   * the registry (declared by a module, or found in the catalog), and every
   * namespace folder in the catalog. Read on every store write, so the list
   * follows the catalog as it grows.
   */
  reservedNamespaces(): string[] {
    const reserved = new Set<string>();
    for (const entry of this.runner.getRegisteredWorkflows() || []) {
      if (entry && typeof entry.nameSpace === 'string' && !isUserOwnedWorkflowEntry(entry as any)) {
        reserved.add(entry.nameSpace);
      }
    }
    if (this.catalogRoot) {
      try {
        for (const dirent of fs.readdirSync(this.catalogRoot, { withFileTypes: true })) {
          // A user namespace belongs to the store, never to the catalog.
          if (dirent.isDirectory() && !isUserWorkflowNamespace(dirent.name)) reserved.add(dirent.name);
        }
      } catch {
        // No catalog folder: nothing more is reserved.
      }
    }
    return [...reserved];
  }

  /* ----------------------------- sync ------------------------------------ */

  /**
   * One sync pass. A full pass (the first, and every tenth) reads every
   * runnable version and retires any registered version no longer among
   * them; the others read what changed since the last pass. Passes never
   * overlap: a call during a pass returns that pass. Throws when the store
   * cannot be read; the registry stays as it was.
   */
  sync(options: { full?: boolean } = {}): Promise<IUserDefinitionSyncResult> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.runSyncPass(options.full === true).finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async runSyncPass(requestedFull: boolean): Promise<IUserDefinitionSyncResult> {
    this.assertAvailable();
    const full = requestedFull || !this.loaded || this.syncPasses % DEFINITION_SYNC_FULL_PASS_EVERY === 0;
    const result: IUserDefinitionSyncResult = { full, registered: [], updated: [], retired: [], restored: [], rejected: [] };
    const record = ({ id, change, cached }: IUserDefinitionApplyResult) => {
      if (change !== 'unchanged' && !cached) result[change].push(id);
    };

    if (full) {
      const runnable = await this.store.listRunnable();
      const runnableIds = new Set<string>();
      for (const definition of runnable) {
        runnableIds.add(engineIdOf(definition));
        record(await this.apply(definition));
        this.advanceWatermark(definition.updatedAt);
      }
      // A registered version that is no longer runnable: find out why.
      for (const entry of this.runner.getRegisteredWorkflows() || []) {
        if (!isUserOwnedWorkflowEntry(entry as any) || isRetiredWorkflowEntry(entry as any)) continue;
        if (runnableIds.has(entryId(entry))) continue;
        const current = entry.definitionId ? await this.store.getById(entry.definitionId, { includeDeleted: true }) : null;
        if (current) {
          record(await this.apply(current));
        } else {
          this.retire(entry, 'deleted');
          result.retired.push(entryId(entry));
        }
      }
      // A rejection for a version that is no longer runnable no longer matters.
      for (const id of [...this.rejections.keys()]) {
        if (!runnableIds.has(id)) this.rejections.delete(id);
      }
      this.loaded = true;
    } else {
      const since = this.syncWatermark ? new Date(this.syncWatermark.getTime() - DEFINITION_SYNC_OVERLAP_MS) : null;
      const changes = await this.store.changedSince(since);
      for (const definition of changes.definitions) record(await this.apply(definition));
      this.advanceWatermark(changes.watermark);
    }

    this.syncPasses += 1;
    const changed = result.registered.length + result.updated.length + result.retired.length
      + result.restored.length + result.rejected.length;
    if (changed > 0) {
      logger.info(
        `User-owned workflow definition sync (${full ? 'full' : 'changes'}): ${result.registered.length} registered, `
        + `${result.updated.length} updated, ${result.retired.length} retired, ${result.restored.length} restored, `
        + `${result.rejected.length} rejected`,
      );
    }
    return result;
  }

  private advanceWatermark(candidate: unknown): void {
    const time = timeOf(candidate);
    if (time !== null && (!this.syncWatermark || time > this.syncWatermark.getTime())) {
      this.syncWatermark = new Date(time);
    }
  }

  private scheduleNextSync(): void {
    if (!this.running || this.syncIntervalMs <= 0 || this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.sync()
        .catch((error) =>
          logger.warn(`User-owned workflow definition sync failed; the registry stays as last loaded (${messageOf(error)})`))
        .finally(() => this.scheduleNextSync());
    }, this.syncIntervalMs);
    // The sync must not keep the process alive on its own.
    this.syncTimer.unref?.();
  }

  private assertAvailable(): void {
    if (!this.store.isAvailable()) throw new UserDefinitionsUnavailableError();
  }

  /* ----------------------------- applying one version -------------------- */

  /** Bring this server's registry in line with one stored version. */
  private async apply(record: WorkflowDefinitionRecord): Promise<IUserDefinitionApplyResult> {
    const id = engineIdOf(record);
    if (!record || record.status === 'draft' || !record.version) return { id, change: 'unchanged' };

    const entry = (this.runner.getRegisteredWorkflows() || []).find((candidate) => entryId(candidate) === id);

    // The id belongs to a platform workflow: never touch it.
    if (entry && !isUserOwnedWorkflowEntry(entry as any)) {
      if (!isRunnable(record)) return { id, change: 'unchanged' };
      return this.reject(record, [{
        code: USER_WORKFLOW_PROBLEM_CODES.ID_TAKEN,
        message: `${id} is already registered by a module or the catalog`,
      }]);
    }

    if (!isRunnable(record)) {
      this.rejections.delete(id);
      if (!entry) return { id, change: 'unchanged' };
      const reason = retirementReason(record);
      entry.definitionUpdatedAt = record.updatedAt;
      if (entry.retired?.reason === reason) return { id, change: 'unchanged' };
      const wasRetired = isRetiredWorkflowEntry(entry as any);
      this.retire(entry, reason);
      return { id, change: wasRetired ? 'unchanged' : 'retired' };
    }

    if (entry) {
      const wasRetired = isRetiredWorkflowEntry(entry as any);
      const fields = this.ownershipFields(record);
      // Two writes in the same millisecond carry the same `updatedAt`, so the
      // sharing settings are compared as well: a sharing change must never be
      // skipped.
      if (!wasRetired && timeOf(entry.definitionUpdatedAt) === timeOf(record.updatedAt) && sameOwnership(entry, fields)) {
        return { id, change: 'unchanged' };
      }
      // A version built trusted is enabled again only while its promotion
      // still holds: a withdrawn promotion keeps it retired (WP-34).
      if (wasRetired && entry.promotion && !verifiedPromotionOf(record)) {
        entry.definitionUpdatedAt = record.updatedAt;
        logger.warn(`User-owned workflow ${id} was built trusted and its promotion no longer holds; it stays retired`);
        return { id, change: 'unchanged' };
      }
      // A version's content never changes, so only its owner, client and
      // sharing settings are refreshed.
      Object.assign(entry, fields, { retired: null });
      if (wasRetired) logger.info(`User-owned workflow ${id} was enabled again`);
      return { id, change: wasRetired ? 'restored' : 'updated' };
    }

    const known = this.rejections.get(id);
    if (known && known.definitionId === hex(record._id) && known.definitionUpdatedAt
      && known.definitionUpdatedAt.getTime() === timeOf(record.updatedAt)) {
      return { id, change: 'rejected', problems: known.problems, cached: true };
    }

    // The tier comes from the stored promotion record, checked against the
    // version's own content, and from nothing else (WP-34).
    const promotion = verifiedPromotionOf(record);
    if (!promotion && (record.trustTier === 'trusted' || (record as any).promotion)) {
      logger.warn(
        `User-owned workflow ${id} is marked trusted but its promotion does not hold; it is checked and built restricted `
        + `(${promotionRecordProblems(record).join('; ')})`,
      );
    }
    const validation = validateUserWorkflowDefinition(
      record, this.runner.getStepRegistry(), { tier: promotion ? 'trusted' : 'restricted' },
    );
    if (validation.ok === false) return this.reject(record, validation.problems);

    try {
      this.runner.registerWorkflow(this.entryFor(record, validation.definition, promotion));
    } catch (error) {
      return this.reject(record, [{ code: USER_WORKFLOW_PROBLEM_CODES.BUILD_FAILED, message: messageOf(error) }]);
    }
    this.rejections.delete(id);
    logger.info(`Registered user-owned workflow ${id} (${promotion ? 'trusted, promoted' : 'restricted'})`);
    return { id, change: 'registered' };
  }

  private ownershipFields(record: WorkflowDefinitionRecord): Partial<IWorkflow> {
    return {
      origin: 'user',
      ownerId: hex(record.ownerId),
      clientId: hex(record.clientId),
      clientKey: String(record.clientKey),
      access: accessOf(record),
      definitionId: hex(record._id),
      definitionUpdatedAt: record.updatedAt,
    };
  }

  private entryFor(
    record: WorkflowDefinitionRecord,
    definition: YamlWorkflowDefinition,
    promotion: IVerifiedPromotion | null,
  ): IWorkflow {
    return {
      nameSpace: record.nameSpace,
      name: record.name,
      version: String(record.version),
      // No `location`: the source is the store, never a file, so nothing
      // copies it into the catalog and nothing reads it from disk.
      component: null,
      category: 'user-definition',
      workflowType: 'YAML',
      isActive: true,
      props: definition,
      ...this.ownershipFields(record),
      // Informational; the builder asks `workflowBuildTier`, which trusts only `promotion`.
      trustTier: promotion ? 'trusted' : 'restricted',
      promotion,
      retired: null,
    } as IWorkflow;
  }

  private retire(entry: IWorkflow, reason: UserWorkflowRetirementReason): void {
    entry.retired = { reason, at: this.now() };
    logger.info(`User-owned workflow ${entryId(entry)} is ${reason}; it can no longer be seen or started`);
  }

  private reject(record: WorkflowDefinitionRecord, problems: IUserWorkflowProblem[]): IUserDefinitionApplyResult {
    const id = engineIdOf(record);
    const updatedAt = timeOf(record.updatedAt);
    this.rejections.set(id, {
      id,
      definitionId: hex(record._id),
      nameSpace: record.nameSpace,
      name: record.name,
      version: String(record.version),
      ownerId: hex(record.ownerId),
      clientId: hex(record.clientId),
      definitionUpdatedAt: updatedAt === null ? null : new Date(updatedAt),
      at: this.now(),
      problems,
    });
    logger.warn(
      `User-owned workflow ${id} was not registered: ${problems.map((problem) => `[${problem.code}] ${problem.message}`).join('; ')}`,
    );
    return { id, change: 'rejected', problems };
  }
}

export default UserWorkflowDefinitions;
