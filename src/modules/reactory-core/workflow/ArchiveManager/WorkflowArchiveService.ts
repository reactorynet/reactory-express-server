/**
 * WorkflowArchiveService — move terminal workflow runs out of the live MongoDB
 * collection onto disk as compressed NDJSON, WITHOUT ever losing one.
 *
 * WHY
 * ---
 * The `workflows` collection is append-only: every run adds a document that
 * embeds its whole `executionPointers` array (average ~65 KB). At the time of
 * writing it held ~69,000 instances / ~4.4 GB, so every dashboard statistic and
 * registry read traverses data that nobody will ever open again. `sweepExpiredInstances`
 * bounded that by DELETING old runs. This service supersedes it by ARCHIVING them
 * first: the hot set still shrinks, but history is recoverable from
 * `<REACTORY_DATA>/workflows/archive/...`.
 *
 * ORDER OF OPERATIONS (the part that must not be got wrong)
 * --------------------------------------------------------
 * Per batch:
 *   1. page the eligible instances (never load the whole set),
 *   2. write `instances[.NNN].ndjson.gz`,
 *   3. VERIFY: re-open the gzip, count lines, parse every line, compare the id
 *      set to the batch,
 *   4. copy + gzip the matching `logs/<instanceId>.log` into the bucket
 *      (a missing log is normal — it is recorded, not failed),
 *   5. persist the bucket manifest (so an interrupted run knows what is already
 *      on disk),
 *   6. ONLY THEN delete the batch from MongoDB,
 *   7. update the root `archive/manifest.index.json`.
 *
 * A crash between 5 and 6 leaves a manifest row for a row that is still in
 * Mongo — recoverable (the rerun sees it as already archived and deletes it).
 * A crash between 4 and 6 leaves an archived part with no delete — also
 * recoverable (same path). Deleting before verifying is unrecoverable data
 * loss, so it is not implemented as a possibility: there is no delete call
 * before `verifyPart()` returns ok.
 *
 * IDEMPOTENCY
 * -----------
 * The bucket name comes from the CUTOFF, not "now", so rerunning the same
 * window writes to the same bucket. Parts are appended, never rewritten
 * (`instances.ndjson.gz`, then `instances.002.ndjson.gz`, ...). An instance id
 * already present in the bucket manifest is not written again; it is only
 * deleted (which is how an interrupted run resumes).
 *
 * ORPHANED DEFINITIONS
 * --------------------
 * A definition directory can hold `logs/` with no YAML beside it (verified:
 * `catalog/core/CleanCacheWorkflow/1.0.0/logs`). This service never walks the
 * catalog: it resolves each log path from the instance's own
 * `workflowDefinitionId`, so an orphaned directory is simply invisible to it.
 * DECISION: orphaned log files are deliberately LEFT IN PLACE — they have no
 * instance row to correlate with, and purging/relocating them belongs to the
 * archive-purge ticket (Ticket C), which owns the retention policy for
 * `catalog/.../logs`.
 */

import * as fs from 'fs';
import * as nodePath from 'path';
import logger from '../../../../logging';
import type { IPersistenceProvider, WorkflowInstance } from '@reactorynet/workflow-es';
import { WorkflowESStatus } from '../LifecycleManager/models/workflow-enums';
import {
  ARCHIVE_INDEX_FILENAME,
  BUCKET_MANIFEST_FILENAME,
  bucketNameForCutoff,
  partFileName,
  parseWorkflowDefinitionId,
  resolveArchiveRoot,
  resolveBucketDir,
  resolveArchivedLogSegmentPath,
  resolveBucketLockPath,
  resolveCatalogRoot,
  resolveDefinitionLogDir,
  resolveLiveLogPath,
  resolveRunLockPath,
  sanitisePathSegment,
} from './archivePaths';
import {
  directoryExists,
  gzipFile,
  pathExists,
  acquireFileLock,
  listSubdirectoryNames,
  readJsonFile,
  releaseFileLock,
  removeFileIfPresent,
  verifyNdjsonGz,
  writeJsonAtomic,
  writeNdjsonGz,
  type INdjsonPartVerification,
  type INdjsonPartWriteResult,
} from './archiveIo';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Terminal-only statuses may be archived. Live work is never touched. */
export const ARCHIVABLE_STATUSES: WorkflowESStatus[] = [
  WorkflowESStatus.COMPLETE,
  WorkflowESStatus.TERMINATED,
];

/** Workflow definition this feature's scheduled YAML workflow runs as. */
export const ARCHIVE_WORKFLOW_ID = 'core.ArchiveWorkflowRuns@1.0.0';

/** Defaults, documented in the ticket and mirrored by the YAML workflow. */
export const ARCHIVE_DEFAULTS = {
  olderThanDays: 30,
  batchSize: 100,
  maxBatches: 20,
  delayBetweenBatchesMs: 0,
} as const;

/**
 * Environment key that configures the archive window, in days.
 *
 * ONE SOURCE OF TRUTH (RC1). The purge workflow (Ticket C) resolves the archive
 * window from this same key to decide whether a purge is allowed at all
 * (`purgeWindow > archiveWindow`), and skips buckets that hold a lock. If the
 * window were hard-coded here instead, an operator could widen the archive (say
 * 200 days) and the purge would still believe it was 30 — permitting a purge
 * that deletes the bucket being written. So: this key, or the default, and
 * nothing else.
 */
export const ARCHIVE_WINDOW_ENV_KEY = 'REACTORY_WORKFLOW_ARCHIVE_DAYS';

/*
 * DUPLICATION TO CONSOLIDATE AT MERGE (review round 1).
 * The purge workflow (#166) exports its own `resolveArchiveWindowDays` for the
 * same key. Both read the same variable today, so neither can drift in practice —
 * but two implementations can diverge on EDGE CASES (what counts as "unset", how
 * a malformed value is treated). When both branches land, #166 should import this
 * one so there is a single definition. Related: #166 permits a caller to override
 * the window DOWNWARDS, which would break the "the two agree" invariant this
 * resolver is built to protect — that override should be removed or clamped to
 * the configured value.
 */

/** Archive window used when neither the caller nor the environment says otherwise. */
export const DEFAULT_ARCHIVE_WINDOW_DAYS = ARCHIVE_DEFAULTS.olderThanDays;

/**
 * Resolve the archive window in days.
 *
 * Order: explicit caller value → `REACTORY_WORKFLOW_ARCHIVE_DAYS` → 30.
 *
 * A value that is not a positive integer is a configuration error and throws:
 * silently falling back to 30 would make the archive and the purge disagree
 * about the window, which is the exact failure this resolver exists to prevent.
 */
export function resolveArchiveWindowDays(override?: unknown): number {
  // "Not supplied" includes an empty value and an UNRESOLVED workflow template
  // (`${input.olderThanDays}` when the step has no default): neither is a number
  // an operator typed, and both must fall through to the environment rather than
  // fail the run or be coerced to NaN.
  const text = override === undefined || override === null ? '' : String(override).trim();
  const supplied = text !== '' && !text.includes('${');

  if (supplied) {
    const parsed = toPositiveInteger(text);
    if (parsed === null) {
      throw new Error(
        `archiveWorkflowInstances: olderThanDays must be a positive integer (received ${JSON.stringify(override)})`,
      );
    }
    return parsed;
  }

  const raw = process.env[ARCHIVE_WINDOW_ENV_KEY];
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_ARCHIVE_WINDOW_DAYS;

  const parsed = toPositiveInteger(raw);
  if (parsed === null) {
    throw new Error(
      `${ARCHIVE_WINDOW_ENV_KEY} must be a positive integer number of days (received ${JSON.stringify(raw)})`,
    );
  }
  return parsed;
}

function toPositiveInteger(value: unknown): number | null {
  const text = String(value).trim();
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) return null;
  return parsed;
}

/** Why a run stopped. Structured so callers need not parse the message. */
export type WorkflowArchiveStopReason =
  /** The eligible set is exhausted. */
  | 'exhausted'
  /** `maxBatches` was reached with work remaining. */
  | 'maxBatches'
  /** The oldest page is entirely salvage-blocked. */
  | 'salvage'
  /** Nothing was eligible in the first place. */
  | 'noEligible'
  /** Another archive run (in this or another process) holds the run lock. */
  | 'locked';

export interface IWorkflowArchiveInput {
  /** Archive terminal instances created more than this many days ago. Default 30. */
  olderThanDays?: number;
  /**
   * Statuses eligible for archiving. Defaults to Complete + Terminated.
   * Runnable/Suspended are rejected — they are live work.
   */
  statuses?: Array<WorkflowESStatus | string | number>;
  /** Instances per batch. Default 100, capped at 500 (the provider page cap). */
  batchSize?: number;
  /** Batches per call. Default 20, capped at 200. `hasMore` reports the rest. */
  maxBatches?: number;
  /** Report the eligible count without writing or deleting anything. */
  dryRun?: boolean;
  /**
   * DEPRECATED AND IGNORED. Verification is the invariant the whole feature
   * exists for (B2: "NEVER delete before step 3 passes"), not a tuning knob, so
   * every written part is always read back before any row is deleted. The field
   * is still accepted so existing callers do not break; passing `false` logs a
   * WARN and changes nothing.
   */
  verify?: boolean;
  /**
   * Pause between batches. Default 0. Operators are expected to set this when
   * running against a live database: streaming tens of thousands of 65 KB
   * documents is exactly the query shape that saturates one.
   */
  delayBetweenBatchesMs?: number;
}

export interface IWorkflowArchiveResult {
  success: boolean;
  message: string;
  /**
   * Instances matched by the retention predicate that THIS call accounted for.
   *
   * For a dry run that is the EXACT eligible count from the provider (the whole
   * backlog, not one page). For a real run it is everything the bounded run
   * handled: `archived + alreadyArchived + skippedSalvage`.
   *
   * It exists so a caller does not have to scrape a number out of `message`.
   * `sweepWorkflowInstances` reports it as `IWorkflowRetentionResult.matched`, and
   * a dry run used to lose the count entirely because `archived`/`deleted` are 0
   * by definition there — the PR #144 "nothing matched" bug in a new place.
   */
  eligible: number;
  /** Instances exported to disk by THIS run (excludes already-archived rows). */
  archived: number;
  /** Instances removed from the live collection by this run. */
  deleted: number;
  /** Log files copied into the archive bucket. */
  logsMoved: number;
  /** Instances with no log file on disk (recorded in the manifest, not an error). */
  logsMissing: number;
  /** Instances skipped because they still owe salvage work (never archived, never deleted). */
  skippedSalvage: number;
  /** Instances skipped because a previous run already archived them (delete-only resume). */
  alreadyArchived: number;
  batches: number;
  /** True when the eligible set is not exhausted (hit `maxBatches`). */
  hasMore: boolean;
  /** Structured reason the run ended — see {@link WorkflowArchiveStopReason}. */
  stopReason: WorkflowArchiveStopReason;
  /**
   * Instances whose manifest entry had lost its payload on disk (part or log
   * file gone) and were therefore RE-ARCHIVED instead of deleted. Non-zero means
   * something pruned the bucket without updating the manifest.
   */
  rearchived: number;
  cutoff: string;
  archiveRoot: string;
  /** Total bytes written by this run: NDJSON parts plus gzipped logs. */
  bytesWritten: number;
  durationMs: number;
  dryRun: boolean;
  /** Bucket directories touched (relative to the archive root). */
  buckets: string[];
}

/** Input for the low-level service constructor. */
export interface IWorkflowArchiveServiceOptions {
  persistence: IPersistenceProvider;
  /** REACTORY_DATA equivalent. */
  dataRoot: string;
  /** Defaults to `<dataRoot>/workflows/archive`. */
  archiveRoot?: string;
  /** Defaults to `<dataRoot>/workflows/catalog`. */
  catalogRoot?: string;
  /**
   * Salvage guard. Returns a truthy value when the row still owes salvage work
   * (its document is the only pointer to an unpublished worktree), in which case
   * the row is neither archived nor deleted.
   */
  salvageGuard?: (instance: WorkflowInstance) => Promise<unknown>;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Provider label recorded in the manifest. */
  providerName?: string;
  providerVersion?: string;
}

/**
 * Raised when an archive run reports failure.
 *
 * RC3: `ServiceInvokeStep` only reports a failed step when the invoked method
 * THROWS. Returning `{ success: false }` therefore marked the scheduled workflow
 * COMPLETE, so a verification failure or a locked archive root silently stopped
 * retention while every dashboard showed green. The result is preserved on the
 * error so programmatic callers lose nothing.
 */
export class WorkflowArchiveFailureError extends Error {
  readonly result: IWorkflowArchiveResult;

  constructor(result: IWorkflowArchiveResult) {
    super(result.message || 'Workflow archive failed');
    this.name = 'WorkflowArchiveFailureError';
    this.result = result;
  }
}

/** Raised when a written part cannot be read back. Nothing is deleted. */
export class ArchiveVerificationError extends Error {
  readonly partFile: string;
  readonly reason: string;

  constructor(partFile: string, reason: string) {
    super(
      `Workflow archive verification failed for ${partFile}: ${reason}. ` +
        'Nothing was deleted from the workflow collection.',
    );
    this.name = 'ArchiveVerificationError';
    this.partFile = partFile;
    this.reason = reason;
  }
}

/** One written NDJSON part, as recorded in the bucket manifest. */
export interface IArchivePartRecord {
  file: string;
  count: number;
  bytes: number;
  sha256: string;
  writtenAt: string;
  /**
   * Always true for parts this service writes: the gzip was re-read and matched
   * to the batch before the source rows were deleted. Present on the record so a
   * later audit can tell a verified part from a hand-placed one.
   */
  verified?: boolean;
  /** Set when the part file was found to be gone and the record could not be used. */
  missing?: boolean;
}

/** Per-instance bookkeeping inside a bucket manifest. */
export interface IArchiveInstanceRecord {
  /** 1-based part index this instance was written to. */
  p: number;
  /** 1 when a log was archived, 0 when the instance had no log file. */
  l: 0 | 1;
  /**
   * Number of rotated log SEGMENTS archived (0 when `l` is 0). A run whose log
   * exceeded winston's 10 MB rotation threshold has more than one; recording the
   * count is what lets the resume path prove every segment still exists.
   */
  s?: number;
}

/**
 * `manifest.json` for one archive bucket.
 *
 * Deliberately self-describing: a restore tool needs the definition id, the
 * cutoff and the part checksums, and an operator needs to see which runs had no
 * log. `instances` is a compact id → {part, log} map so the resume logic can
 * answer "is this id already archived?" from one small file.
 */
export interface IArchiveBucketManifest {
  schemaVersion: 1;
  bucket: string;
  definitionId: string;
  nameSpace: string;
  name: string;
  version: string;
  olderThanDays: number;
  cutoff: string;
  createdAt: string;
  updatedAt: string;
  provider: { name: string; version: string };
  parts: IArchivePartRecord[];
  instances: Record<string, IArchiveInstanceRecord>;
  /** Ids whose log file did not exist on disk. */
  missingLogIds: string[];
  totals: {
    instances: number;
    logsArchived: number;
    logsMissing: number;
    /** Bytes of the NDJSON parts only (the instance payload); logs are sized per file. */
    bytes: number;
  };
}

/** Root `archive/manifest.index.json` — one row per bucket, across definitions. */
export interface IArchiveIndex {
  schemaVersion: 1;
  updatedAt: string;
  buckets: Record<
    string,
    {
      definitionId: string;
      bucket: string;
      path: string;
      instances: number;
      logsArchived: number;
      logsMissing: number;
      bytes: number;
      updatedAt: string;
    }
  >;
}

/** Instance document as it is written to NDJSON. */
type ArchiveRecord = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class WorkflowArchiveService {
  private readonly persistence: IPersistenceProvider;
  private readonly dataRoot: string;
  private readonly archiveRoot: string;
  private readonly catalogRoot: string;
  private readonly salvageGuard?: (instance: WorkflowInstance) => Promise<unknown>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly providerName: string;
  private readonly providerVersion: string;
  private readonly log: Pick<typeof logger, 'debug' | 'info' | 'warn' | 'error'>;
  /** Per-definition `logs/` filename index, built once per run. */
  private readonly logIndex: Map<string, Set<string>> = new Map();

  constructor(options: IWorkflowArchiveServiceOptions) {
    if (!options?.persistence) {
      throw new Error('WorkflowArchiveService requires a persistence provider');
    }
    if (!options?.dataRoot) {
      throw new Error('WorkflowArchiveService requires a data root (REACTORY_DATA)');
    }

    this.persistence = options.persistence;
    this.dataRoot = options.dataRoot;
    this.archiveRoot = options.archiveRoot || resolveArchiveRoot(options.dataRoot);
    this.catalogRoot = options.catalogRoot || resolveCatalogRoot(options.dataRoot);
    this.salvageGuard = options.salvageGuard;
    this.now = options.now || (() => Date.now());
    this.sleep =
      options.sleep ||
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.providerName =
      options.providerName || options.persistence.constructor?.name || 'unknown-provider';
    this.providerVersion = options.providerVersion || readWorkflowEsVersion();
    this.log = logger as unknown as Pick<typeof logger, 'debug' | 'info' | 'warn' | 'error'>;
  }

  /**
   * Archive (then delete) terminal workflow instances older than a cutoff.
   *
   * @see IWorkflowArchiveInput for the bounded-batch / dry-run contract, which
   * mirrors `sweepExpiredInstances` so operators have one mental model.
   */
  public async archiveWorkflowInstances(
    input: IWorkflowArchiveInput = {},
  ): Promise<IWorkflowArchiveResult> {
    const startedAt = this.now();
    // RC1: one resolver, which is also what the purge workflow reads. Never a
    // literal default here — see resolveArchiveWindowDays.
    const olderThanDays = resolveArchiveWindowDays(input?.olderThanDays);

    const batchSize = clampInt(
      Number(input?.batchSize ?? ARCHIVE_DEFAULTS.batchSize),
      1,
      500,
    );
    const maxBatches = clampInt(
      Number(input?.maxBatches ?? ARCHIVE_DEFAULTS.maxBatches),
      1,
      200,
    );
    // `dryRun` arrives as a STRING when this is called from a YAML
    // `service_invoke` (`${input.dryRun}` interpolates to "true"/"false").
    // A strict `=== true` would silently turn every scheduled dry run into a
    // real, deleting run — the most dangerous possible mis-parse here.
    const dryRun = coerceBoolean(input?.dryRun, false);

    // F2: verification is NOT optional. It is the invariant B2 states absolutely
    // ("NEVER delete before step 3 passes"), and a part that was never read back
    // is indistinguishable afterwards from one that was (its sha256 is computed
    // at write time). `verify` survives only as a compatibility no-op.
    if (input?.verify !== undefined && !coerceBoolean(input.verify, true)) {
      this.log.warn(
        'Workflow archive: verify=false was requested and is IGNORED — every written ' +
          'part is verified before any row is deleted. Verification cannot be disabled.',
      );
    }
    const delayMs = clampInt(
      Number.isFinite(Number(input?.delayBetweenBatchesMs))
        ? Number(input?.delayBetweenBatchesMs)
        : ARCHIVE_DEFAULTS.delayBetweenBatchesMs,
      0,
      30_000,
    );

    const statuses = normaliseArchivableStatuses(input?.statuses);
    const cutoff = new Date(startedAt - olderThanDays * 24 * 60 * 60 * 1000);
    // N5: `createdBefore` is an INCLUSIVE upper bound in the provider contract, so
    // "older than N days" includes a row created at exactly the cutoff
    // millisecond. That is deliberate and harmless (one instant), but it must not
    // be "fixed" into an exclusive filter: `cutoff` is also what names the archive
    // bucket, and an off-by-one-millisecond change would move both the bucket and
    // the resume predicate between runs.
    const bucket = bucketNameForCutoff(cutoff);

    const base: IWorkflowArchiveResult = {
      success: true,
      message: '',
      archived: 0,
      deleted: 0,
      logsMoved: 0,
      logsMissing: 0,
      skippedSalvage: 0,
      alreadyArchived: 0,
      eligible: 0,
      batches: 0,
      hasMore: false,
      stopReason: 'noEligible',
      rearchived: 0,
      cutoff: cutoff.toISOString(),
      archiveRoot: this.archiveRoot,
      bytesWritten: 0,
      durationMs: 0,
      dryRun,
      buckets: [],
    };

    // ── Dry run ────────────────────────────────────────────────────────────
    // One page is enough: the provider already runs countDocuments on the same
    // filter, so `total` is the EXACT eligible count. Paging would cap the
    // report at batchSize and under-state a backlog — the failure mode that made
    // a "nothing matched" message appear before a 67,000-row delete.
    if (dryRun) {
      const page = await this.persistence.queryWorkflowInstances({
        status: statuses,
        createdBefore: cutoff,
        take: 1,
        skip: 0,
        sortField: 'createTime',
        sortOrder: 'asc',
      });

      const eligible =
        typeof page?.total === 'number' && page.total >= 0
          ? Math.max(page.total, page?.instances?.length ?? 0)
          : page?.instances?.length ?? 0;

      return {
        ...base,
        // Structured, so a caller never has to parse the sentence below (BL1).
        eligible,
        message:
          eligible > 0
            ? `Dry run: ${eligible} terminal workflow instance(s) older than ${cutoff.toISOString()} would be archived to ${this.archiveRoot} and deleted from the live collection. Nothing was written or deleted.`
            : `Dry run: no terminal workflow instances older than ${cutoff.toISOString()} are eligible for archiving. Nothing was written or deleted.`,
        durationMs: this.now() - startedAt,
      };
    }

    // ── Real run ───────────────────────────────────────────────────────────
    // BL1: exclusive run lock, taken BEFORE the first write and released in the
    // finally below. Two retention timers (one per pod) both run this service;
    // without the lock they can pick the same part index, truncate each other's
    // file and each persist a last-writer-wins manifest while the rows of the
    // run whose manifest lost are already gone from MongoDB. A dry run writes
    // nothing, so it does not contend for the lock.
    // Taking the lock creates `<archiveRoot>`, so remember whether the root is
    // ours: a run that turns out to have nothing to do must leave the filesystem
    // exactly as it found it (the "clean no-op" acceptance criterion).
    const rootExistedBeforeRun = fs.existsSync(this.archiveRoot);

    const runLockPath = resolveRunLockPath(this.archiveRoot);
    const lock = acquireFileLock(
      runLockPath,
      { note: `workflow-archive olderThanDays=${olderThanDays}` },
      { now: () => this.now() },
    );

    if (!lock.acquired) {
      const holder = lock.holder;
      const holderText = holder
        ? ` (held by pid ${holder.pid} on ${holder.host} since ${holder.startedAt})`
        : '';
      const message =
        `Workflow archive did not run: another archive run holds ${runLockPath}${holderText}. ` +
        'Only one run may write to an archive root at a time, because part indices and the ' +
        'bucket manifest are last-writer-wins. Nothing was written and nothing was deleted.';
      this.log.warn(message);
      return {
        ...base,
        success: false,
        message,
        stopReason: 'locked',
        durationMs: this.now() - startedAt,
      };
    }

    let outcome: IWorkflowArchiveResult | null = null;
    try {
      outcome = await this.runArchive({
        input,
        startedAt,
        olderThanDays,
        batchSize,
        maxBatches,
        delayMs,
        statuses,
        cutoff,
        bucket,
        base,
      });
      return outcome;
    } finally {
      // Never leave the lock behind: this must hold for the verification-failure
      // path and for anything thrown out of the batch loop.
      releaseFileLock(runLockPath);

      // ...and if this run created the archive root only to hold the lock, and
      // then wrote nothing, take the empty directory back out. rmdir (not rm -r)
      // refuses to touch a root that has content, so this cannot delete a part.
      const wroteNothing =
        outcome !== null &&
        outcome.buckets.length === 0 &&
        outcome.archived === 0 &&
        outcome.deleted === 0 &&
        outcome.rearchived === 0;
      if (!rootExistedBeforeRun && wroteNothing) {
        try {
          fs.rmdirSync(this.archiveRoot);
        } catch {
          // Root not empty (or already gone): nothing to clean up.
        }
      }
    }
  }

  /**
   * The archiving proper, once the run lock is held.
   *
   * Split out so the lock's `finally` is impossible to bypass: there is exactly
   * one call site and it is inside the try/finally above.
   */
  private async runArchive(args: {
    input: IWorkflowArchiveInput;
    startedAt: number;
    olderThanDays: number;
    batchSize: number;
    maxBatches: number;
    delayMs: number;
    statuses: WorkflowESStatus[];
    cutoff: Date;
    bucket: string;
    base: IWorkflowArchiveResult;
  }): Promise<IWorkflowArchiveResult> {
    const {
      startedAt,
      olderThanDays,
      batchSize,
      maxBatches,
      delayMs,
      statuses,
      cutoff,
      bucket,
      base,
    } = args;

    const manifests = new Map<string, IArchiveBucketManifest>();
    const bucketsTouched = new Set<string>();
    /**
     * Buckets this run has written into, and whose `.archive.lock` marker it
     * therefore holds (BL1.2). Ticket C's purge skips any bucket containing
     * `.lock` or `.archive.lock`; writing the marker is what makes that
     * cross-ticket guard real while we are appending.
     */
    const bucketMarkers = new Set<string>();
    let archived = 0;
    let deleted = 0;
    let logsMoved = 0;
    let logsMissing = 0;
    let skippedSalvage = 0;
    let alreadyArchived = 0;
    let rearchived = 0;
    let bytesWritten = 0;
    let batches = 0;
    let lastBatchSize = 0;
    let salvageBlocked = false;

    try {
    for (let batch = 0; batch < maxBatches; batch += 1) {
      // Always page from 0: the previous batch was deleted, so the next-oldest
      // window slides up. Offsets would skip rows we just removed.
      const page = await this.persistence.queryWorkflowInstances({
        status: statuses,
        createdBefore: cutoff,
        take: batchSize,
        skip: 0,
        sortField: 'createTime',
        sortOrder: 'asc',
      });

      const instances = page?.instances ?? [];
      if (instances.length === 0) break;

      batches += 1;
      lastBatchSize = instances.length;

      // Salvage guard: the instance row is the only pointer to a worktree that
      // still owes unpublished work. It must not leave the collection, and
      // archiving it would only be re-archived next run — so skip entirely.
      const candidates: WorkflowInstance[] = [];
      for (const instance of instances) {
        if (this.salvageGuard && (await this.salvageGuard(instance))) {
          skippedSalvage += 1;
          continue;
        }
        candidates.push(instance);
      }

      if (candidates.length === 0) {
        // Every row on this page is salvage-blocked. Paging from 0 would return
        // the same rows forever, so stop and report the backlog.
        salvageBlocked = true;
        break;
      }

      const groupKey = (instance: WorkflowInstance): string =>
        String((instance as any).workflowDefinitionId || '');
      const groups = new Map<string, WorkflowInstance[]>();
      for (const instance of candidates) {
        const key = groupKey(instance);
        const list = groups.get(key);
        if (list) list.push(instance);
        else groups.set(key, [instance]);
      }

      const deletableIds: string[] = [];
      // Ids re-encoded this batch because their manifest entry had lost its
      // payload. They are written but deliberately NOT deleted in the same pass:
      // deleting them here would mean trusting the manifest twice — once to
      // notice the loss, once to certify the brand-new part — and the whole point
      // of F1 is to stop relying on the manifest for that decision. The next run
      // re-checks the fresh part and deletes then, which costs one extra pass and
      // removes a class of mistake.
      const rearchivedIds = new Set<string>();
      const batchStats = { archived: 0, logsMoved: 0, logsMissing: 0 };

      // Write + verify + manifest for every definition group in the batch FIRST.
      for (const [definitionId, rows] of groups) {
        const manifest = await this.loadManifest(manifests, definitionId, bucket, olderThanDays, cutoff);
        const bucketDir = resolveBucketDir(this.archiveRoot, definitionId, bucket);

        // BL1.2 / N4 — claim the bucket BEFORE any decision about it, not only
        // before writing. A batch that is entirely already-archived still DELETES
        // those rows, so a purge landing in that window would remove the very
        // bucket whose payload we just certified. Holding the marker for any
        // bucket this run will delete against closes that gap; the marker name is
        // Ticket C's `.archive.lock`, and it is released in the finally below.
        const bucketMarker = resolveBucketLockPath(bucketDir);
        if (!bucketMarkers.has(bucketMarker)) {
          const marker = acquireFileLock(
            bucketMarker,
            { note: `workflow-archive working on ${relativeBucketPath(definitionId, bucket)}` },
            { now: () => this.now() },
          );
          if (!marker.acquired) {
            // Another run holds THIS bucket even though we hold the root lock —
            // e.g. an operator pointed two roots at the same bucket tree. Skip
            // the group rather than interleave; the rows stay in MongoDB.
            this.log.warn(
              `Workflow archive: skipping ${definitionId} — bucket ${bucketDir} is locked by ` +
                'another writer. Its instances were not exported and were not deleted.',
            );
            continue;
          }
          bucketMarkers.add(bucketMarker);
        }

        const fresh: WorkflowInstance[] = [];
        for (const row of rows) {
          const id = instanceId(row);
          if (!id) continue;

          const entry = manifest.instances[id];
          if (entry) {
            // Resume after an interrupted run — but a manifest row is NOT proof
            // that the payload still exists (F1). The manifest is a plain JSON
            // file that survives independently of the parts it describes, so a
            // purge, a partial restore or a truncated write can leave it
            // pointing at nothing. Deleting on the strength of that row alone
            // would destroy the only remaining copy of the run.
            if (this.archivedPayloadIntact(manifest, id, bucketDir)) {
              deletableIds.push(id);
              alreadyArchived += 1;
              continue;
            }

            this.log.warn(
              `Workflow archive: manifest entry for ${id} has no payload on disk ` +
                `(part or log segment missing) — re-archiving instead of deleting.`,
              { definitionId, bucket, part: entry.p, logSegments: entry.s ?? entry.l },
            );
            delete manifest.instances[id];
            const missingIdx = manifest.missingLogIds.indexOf(id);
            if (missingIdx !== -1) manifest.missingLogIds.splice(missingIdx, 1);
            rearchivedIds.add(id);
            rearchived += 1;
          }

          fresh.push(row);
        }

        if (fresh.length === 0) {
          await this.persistManifest(manifest);
          continue;
        }

        // TWO different numbers, and conflating them is a bug:
        //
        //  - `partPosition` is this record's 1-based slot in `manifest.parts`.
        //    `instances[id].p` refers to it, so `parts[entry.p - 1]` must resolve
        //    inside THIS manifest.
        //  - `fileIndex` is the number in the FILENAME. It must never collide with
        //    a part already on disk, because writeNdjsonGz truncates.
        //
        // N1: `fileIndex` is NOT just `parts.length + 1`. If manifest.json is
        // absent or empty (a partial restore, a manual cleanup, a zeroed file)
        // but part files survive, `parts.length` is 0 and starting at 1 would
        // TRUNCATE instances.ndjson.gz — which may hold rows already deleted from
        // Mongo. The directory is authoritative for what EXISTS; the manifest only
        // knows what it recorded. So the file number takes the max of both.
        const partPosition = manifest.parts.length + 1;
        const fileIndex = Math.max(manifest.parts.length, this.highestPartIndexOnDisk(bucketDir)) + 1;
        const partFile = partFileName(fileIndex);
        const absolutePart = `${bucketDir}/${partFile}`;

        const write = await this.writePart(fresh.map(toArchiveRecord), absolutePart);

        // ── MANDATORY verification (B2 / F2). ─────────────────────────────
        // There is no `if (verify)` here on purpose: this is the only gate in
        // front of an irreversible delete, so it always runs.
        const verification = await this.verifyPart(
          absolutePart,
          fresh.map((row) => instanceId(row)),
        );
        if (!verification.ok) {
          // The part is unreadable — remove it so a rerun starts clean, and
          // abort BEFORE any delete. Rows already archived in earlier batches
          // stay deleted (they were verified); this batch stays in Mongo.
          await removeFileIfPresent(absolutePart);
          throw new ArchiveVerificationError(absolutePart, verification.reason || 'unknown reason');
        }

        // Logs. A missing log is normal: there are fewer logs than instances,
        // and runs that failed before their first step never wrote one.
        for (const row of fresh) {
          const id = instanceId(row);
          const logResult = await this.archiveLog(definitionId, id, bucketDir);
          if (logResult.archived) {
            batchStats.logsMoved += 1;
            bytesWritten += logResult.bytes;
            manifest.instances[id] = { p: partPosition, l: 1, s: logResult.segments };
          } else {
            batchStats.logsMissing += 1;
            manifest.instances[id] = { p: partPosition, l: 0, s: 0 };
            if (!manifest.missingLogIds.includes(id)) manifest.missingLogIds.push(id);
          }
          if (!rearchivedIds.has(id)) deletableIds.push(id);
        }

        manifest.parts.push({
          file: partFile,
          count: write.lines,
          bytes: write.bytes,
          sha256: write.sha256,
          writtenAt: new Date(this.now()).toISOString(),
          verified: true,
        });
        manifest.updatedAt = new Date(this.now()).toISOString();
        manifest.totals = recomputeTotals(manifest, bucketDir);

        // Persist BEFORE the delete: this is what makes an interrupted run
        // resumable instead of duplicating parts.
        await this.persistManifest(manifest);

        bucketsTouched.add(relativeBucketPath(definitionId, bucket));
        batchStats.archived += fresh.length;
        bytesWritten += write.bytes;
      }

      // ── The only delete in this service, and it runs after every part in the
      //    batch has been written, verified and recorded in a manifest.
      if (deletableIds.length > 0) {
        deleted += await this.persistence.deleteWorkflowInstances(uniqueIds(deletableIds));
      }

      archived += batchStats.archived;
      logsMoved += batchStats.logsMoved;
      logsMissing += batchStats.logsMissing;

      if (instances.length < batchSize) break;
      if (batch < maxBatches - 1 && delayMs > 0) await this.sleep(delayMs);
    }
    } finally {
      // The markers protect a bucket only while this run may still append to it.
      // Removing them in a finally means a verification failure or a thrown
      // error releases the bucket to the purge just as cleanly as a completed
      // run does — a marker left behind would block purging indefinitely.
      for (const marker of bucketMarkers) {
        try {
          releaseFileLock(marker);
        } catch (error) {
          this.log.warn('Workflow archive: could not remove a bucket lock marker', {
            marker,
            error,
          });
        }
      }
    }

    // hasMore must be accurate rather than optimistic. A partial final batch
    // proves the set is exhausted; a full final batch after maxBatches does not,
    // so ask the provider for the remaining count (index-covered countDocuments
    // on the same filter).
    let hasMore = false;
    if (!salvageBlocked && batches >= maxBatches && lastBatchSize >= batchSize) {
      try {
        const probe = await this.persistence.queryWorkflowInstances({
          status: statuses,
          createdBefore: cutoff,
          take: 1,
          skip: 0,
          sortField: 'createTime',
          sortOrder: 'asc',
        });
        hasMore =
          typeof probe?.total === 'number'
            ? probe.total > 0
            : (probe?.instances?.length ?? 0) > 0;
      } catch (error) {
        hasMore = true;
        this.log.warn('Workflow archive: could not confirm whether work remains', error);
      }
    }

    // A run that touched nothing must not create the archive root: "empty
    // eligible set" is a clean no-op, and writing an empty index would be a
    // visible side effect an operator would have to explain.
    if (bucketsTouched.size > 0 || archived > 0 || deleted > 0) {
      await this.writeIndex().catch((error) => {
        // The bucket manifests are authoritative; a stale index is a reporting
        // problem, not a data-loss one. Never fail the run for it.
        this.log.warn('Workflow archive: failed to update the archive index', error);
      });
    }

    // F10: a structured reason, so a caller draining on `hasMore` does not have
    // to parse prose to learn that rows remain but are salvage-blocked.
    let stopReason: WorkflowArchiveStopReason = 'exhausted';
    if (batches === 0) stopReason = 'noEligible';
    else if (salvageBlocked) stopReason = 'salvage';
    else if (hasMore) stopReason = 'maxBatches';

    const message = buildMessage({
      archived,
      deleted,
      logsMoved,
      logsMissing,
      alreadyArchived,
      rearchived,
      skippedSalvage,
      batches,
      hasMore,
      stopReason,
      cutoff,
      archiveRoot: this.archiveRoot,
    });

    this.log.info(message, {
      archived,
      deleted,
      logsMoved,
      logsMissing,
      batches,
      hasMore,
      archiveRoot: this.archiveRoot,
    });

    return {
      ...base,
      message,
      archived,
      deleted,
      logsMoved,
      logsMissing,
      skippedSalvage,
      alreadyArchived,
      rearchived,
      // One meaning everywhere: what this call matched. For a real run that is
      // everything it touched, including rows it deliberately held back.
      eligible: archived + alreadyArchived + skippedSalvage,
      batches,
      hasMore,
      stopReason,
      bytesWritten,
      durationMs: this.now() - startedAt,
      buckets: [...bucketsTouched].sort(),
    };
  }

  /**
   * Verify one written part.
   *
   * Exposed as an instance method (not a module-local call) so a test can
   * substitute a failing implementation and prove the delete is skipped — the
   * acceptance criterion "a batch that fails verification leaves MongoDB
   * untouched".
   */
  protected async verifyPart(
    file: string,
    expectedIds: string[],
  ): Promise<INdjsonPartVerification> {
    return verifyNdjsonGz(file, expectedIds);
  }

  /**
   * Write one NDJSON part.
   *
   * A seam, not a knob: the default is the streaming writer. It exists so a test
   * can write a genuinely CORRUPT file (truncate it after the write) and prove
   * end-to-end that the verification gate stops the delete — rather than only
   * proving it with a stubbed verifier.
   */
  protected async writePart(
    records: Array<Record<string, unknown>>,
    file: string,
  ): Promise<INdjsonPartWriteResult> {
    return writeNdjsonGz(records, file);
  }

  /**
   * F1 — does the manifest entry for `id` still have its payload on disk?
   *
   * The manifest is the archive's index, and it is a plain JSON file: Ticket C's
   * purge, a partial restore, a truncated write or a manual cleanup can remove
   * the parts while the manifest survives. So a manifest row is a HINT that the
   * run was archived, never proof. Before such a row may be deleted we re-check:
   *
   *  - the part file it points at exists (`parts[p - 1].file`),
   *  - that part record was not already flagged missing this run,
   *  - and, when a log was recorded (`l === 1`), every log SEGMENT still exists.
   *
   * Anything else means "not actually archived": the caller re-archives the row
   * into a new part instead of deleting it.
   */
  private archivedPayloadIntact(
    manifest: IArchiveBucketManifest,
    id: string,
    bucketDir: string,
  ): boolean {
    const entry = manifest.instances[id];
    if (!entry) return false;

    const part = manifest.parts[entry.p - 1];
    if (!part || part.missing) return false;
    if (!fs.existsSync(nodePath.join(bucketDir, part.file))) return false;

    if (entry.l === 1) {
      const segments = Math.max(1, Number(entry.s) || 1);
      for (let segment = 0; segment < segments; segment += 1) {
        if (!fs.existsSync(resolveArchivedLogSegmentPath(bucketDir, id, segment))) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Highest `instances[.NNN].ndjson.gz` part index already present in a bucket.
   *
   * The manifest is the authority on what a part CONTAINS, but the directory is
   * the authority on what EXISTS. When the two disagree — a manifest lost while
   * its parts survive — the directory has to win, or the next run would reuse an
   * index and truncate a file whose rows may already be gone from MongoDB (N1).
   *
   * Returns 0 when there are no parts.
   */
  private highestPartIndexOnDisk(bucketDir: string): number {
    let names: string[];
    try {
      names = fs.readdirSync(bucketDir);
    } catch {
      return 0;
    }

    let highest = 0;
    for (const name of names) {
      if (name === 'instances.ndjson.gz') {
        highest = Math.max(highest, 1);
        continue;
      }
      const match = /^instances\.(\d+)\.ndjson\.gz$/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]) || 0);
    }
    return highest;
  }

  /**
   * Filenames present in a definition's live `logs/` directory, read once per
   * run per definition.
   *
   * One `readdir` per definition is far cheaper than a `stat` per instance, and
   * it is how rotated segments (`<id>1.log`, `<id>2.log`, ...) are discovered
   * without guessing: the name is looked up exactly, so id `ab` never matches
   * `abc.log` and `abc1.log` is never mistaken for a segment of `ab`.
   */
  private logNamesFor(definitionId: string): Set<string> {
    const cached = this.logIndex.get(definitionId);
    if (cached) return cached;

    const logDir = resolveDefinitionLogDir(this.catalogRoot, definitionId);
    let names: Set<string>;
    try {
      names = new Set(fs.readdirSync(logDir));
    } catch {
      names = new Set<string>();
    }
    this.logIndex.set(definitionId, names);
    return names;
  }

  /**
   * Copy + gzip every live log SEGMENT of one instance into the bucket.
   *
   * `InstanceResourceManager` configures winston with `maxsize: 10MB` and
   * `maxFiles: 5`, so a chatty run rotates: segment 0 keeps `<id>.log` and later
   * segments are `<id>1.log`, `<id>2.log`, ... Archiving only segment 0 would
   * silently drop the END of such a run — the part anyone actually reads — and
   * then claim in the manifest that the log had been preserved.
   *
   * Never throws for a miss: a run that failed before its first step wrote no
   * log at all.
   */
  private async archiveLog(
    definitionId: string,
    id: string,
    bucketDir: string,
  ): Promise<{ archived: boolean; bytes: number; segments: number }> {
    if (!id) return { archived: false, bytes: 0, segments: 0 };

    const safeId = sanitisePathSegment(id);
    const names = this.logNamesFor(definitionId);
    const logDir = resolveDefinitionLogDir(this.catalogRoot, definitionId);

    const liveSegments: string[] = [];
    for (let segment = 0; ; segment += 1) {
      // winston's own numbering: segment 0 is `<id>.log`, then `<id>1.log`, ...
      const name = segment === 0 ? `${safeId}.log` : `${safeId}${segment}.log`;
      if (!names.has(name)) break;
      liveSegments.push(nodePath.join(logDir, name));
    }

    if (liveSegments.length === 0) {
      // The directory could not be listed (or was never created): fall back to a
      // direct existence check so a single-segment log is still archived.
      const livePath = resolveLiveLogPath(this.catalogRoot, definitionId, id);
      if (!(await pathExists(livePath))) {
        return { archived: false, bytes: 0, segments: 0 };
      }
      liveSegments.push(livePath);
    }

    let bytes = 0;
    for (let segment = 0; segment < liveSegments.length; segment += 1) {
      const destination = resolveArchivedLogSegmentPath(bucketDir, id, segment);
      // Resume: a previous run may already have written this segment. Its bytes
      // are NOT counted — `bytesWritten` reports what THIS run wrote (N1).
      if (!(await pathExists(destination))) {
        const result = await gzipFile(liveSegments[segment], destination);
        bytes += result.bytes;
      }
    }

    return { archived: true, bytes, segments: liveSegments.length };
  }

  /** Load (once per run) and return the bucket manifest for a definition. */
  private async loadManifest(
    cache: Map<string, IArchiveBucketManifest>,
    definitionId: string,
    bucket: string,
    olderThanDays: number,
    cutoff: Date,
  ): Promise<IArchiveBucketManifest> {
    const cacheKey = `${definitionId}|${bucket}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const bucketDir = resolveBucketDir(this.archiveRoot, definitionId, bucket);
    const existing = await readJsonFile<IArchiveBucketManifest | null>(
      `${bucketDir}/${BUCKET_MANIFEST_FILENAME}`,
      null,
    );

    const parts = parseWorkflowDefinitionId(definitionId);
    const nowIso = new Date(this.now()).toISOString();

    const manifest: IArchiveBucketManifest = existing
      ? {
          ...existing,
          // Defensive: older/hand-edited manifests must not crash the run.
          parts: Array.isArray(existing.parts) ? existing.parts : [],
          instances: existing.instances && typeof existing.instances === 'object'
            ? existing.instances
            : {},
          missingLogIds: Array.isArray(existing.missingLogIds) ? existing.missingLogIds : [],
        }
      : {
          schemaVersion: 1,
          bucket,
          definitionId,
          nameSpace: parts.nameSpace,
          name: parts.name,
          version: parts.version,
          olderThanDays,
          cutoff: cutoff.toISOString(),
          createdAt: nowIso,
          updatedAt: nowIso,
          provider: { name: this.providerName, version: this.providerVersion },
          parts: [],
          instances: {},
          missingLogIds: [],
          totals: { instances: 0, logsArchived: 0, logsMissing: 0, bytes: 0 },
        };

    // F1: mark part records whose file has disappeared. The record is KEPT at its
    // index (renumbering would silently re-point every later `instances[*].p` at
    // the wrong file), but flagged so `archivedPayloadIntact` refuses it and
    // `recomputeTotals` does not count bytes that are not there.
    let sawMissingPart = false;
    for (const part of manifest.parts) {
      if (!part || typeof part.file !== 'string') continue;
      const present = fs.existsSync(nodePath.join(bucketDir, part.file));
      if (!present && !part.missing) {
        part.missing = true;
        sawMissingPart = true;
      } else if (present && part.missing) {
        part.missing = false;
      }
    }
    if (sawMissingPart) {
      this.log.warn(
        `Workflow archive: bucket ${bucketDir} has manifest part record(s) with no file on disk; ` +
          'affected instances will be re-archived, never deleted on the manifest alone.',
      );
      manifest.totals = recomputeTotals(manifest, bucketDir);
    }

    cache.set(cacheKey, manifest);
    return manifest;
  }

  /** Write a bucket manifest to disk. */
  private async persistManifest(manifest: IArchiveBucketManifest): Promise<void> {
    const bucketDir = resolveBucketDir(this.archiveRoot, manifest.definitionId, manifest.bucket);
    if (!(await directoryExists(bucketDir))) {
      fs.mkdirSync(bucketDir, { recursive: true });
    }
    await writeJsonAtomic(`${bucketDir}/${BUCKET_MANIFEST_FILENAME}`, manifest);
  }

  /**
   * Rewrite `archive/manifest.index.json` from the bucket manifests on disk.
   *
   * Rebuilt from disk rather than from the in-memory cache so an index that was
   * lost or corrupted repairs itself on the next run.
   */
  private async writeIndex(): Promise<void> {
    const index: IArchiveIndex = { schemaVersion: 1, updatedAt: new Date(this.now()).toISOString(), buckets: {} };

    // <archiveRoot>/<ns>/<name>/<version>/<bucket> — listSubdirectoryNames
    // returns bare names, so each level is joined back onto its parent.
    const childDirs = (parent: string): string[] =>
      listSubdirectoryNames(parent).map((name: string) => nodePath.join(parent, name));

    for (const nameSpaceDir of childDirs(this.archiveRoot)) {
      for (const nameDir of childDirs(nameSpaceDir)) {
        for (const versionDir of childDirs(nameDir)) {
          for (const bucketDir of childDirs(versionDir)) {
            const manifest = await readJsonFile<IArchiveBucketManifest | null>(
              `${bucketDir}/${BUCKET_MANIFEST_FILENAME}`,
              null,
            );
            if (!manifest) continue;
            const relative = `${relativeBucketPathFromDirs(this.archiveRoot, bucketDir)}`;
            index.buckets[relative] = {
              definitionId: manifest.definitionId,
              bucket: manifest.bucket,
              path: relative,
              instances: manifest.totals?.instances ?? Object.keys(manifest.instances || {}).length,
              logsArchived: manifest.totals?.logsArchived ?? 0,
              logsMissing: manifest.totals?.logsMissing ?? 0,
              bytes: manifest.totals?.bytes ?? 0,
              updatedAt: manifest.updatedAt,
            };
          }
        }
      }
    }

    await writeJsonAtomic(`${this.archiveRoot}/${ARCHIVE_INDEX_FILENAME}`, index);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a provider instance document into the object written to NDJSON.
 *
 * `_id` is normalised to a string: Mongo returns an ObjectId there, and an
 * archive that depends on the driver's `toJSON` behaviour is not something a
 * restore tool should have to reason about. The rest of the document is kept
 * verbatim (including `executionPointers`, which is the whole point of keeping
 * the archive) so a future restore is lossless.
 */
export function toArchiveRecord(instance: WorkflowInstance): ArchiveRecord {
  const source = instance as unknown as Record<string, unknown>;
  const id = instanceId(instance);
  const record: ArchiveRecord = { ...source };

  record._id = id;
  record.id = id;

  // Normalise Date objects to ISO strings so the same document always hashes
  // and compares identically regardless of how it is read back.
  for (const [key, value] of Object.entries(record)) {
    if (value instanceof Date) record[key] = value.toISOString();
  }

  return record;
}

/** Extract the stable id of an instance row (Mongo `_id` or provider `id`). */
export function instanceId(instance: WorkflowInstance | null | undefined): string {
  if (!instance) return '';
  const raw = (instance as any).id ?? (instance as any)._id;
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && typeof raw.toHexString === 'function') return raw.toHexString();
  if (typeof raw === 'object' && typeof raw.toString === 'function') return raw.toString();
  return String(raw);
}

/** Reject non-terminal statuses; default to COMPLETE + TERMINATED. */
export function normaliseArchivableStatuses(
  requested?: Array<WorkflowESStatus | string | number>,
): WorkflowESStatus[] {
  if (!requested || requested.length === 0) return [...ARCHIVABLE_STATUSES];

  const resolved: WorkflowESStatus[] = [];
  for (const value of requested) {
    let numeric: number | undefined;
    if (typeof value === 'number') {
      numeric = value;
    } else {
      const name = String(value).trim().toUpperCase();
      const mapped = (WorkflowESStatus as any)[name];
      numeric = typeof mapped === 'number' ? mapped : Number(name);
    }

    if (numeric === WorkflowESStatus.COMPLETE || numeric === WorkflowESStatus.TERMINATED) {
      if (!resolved.includes(numeric)) resolved.push(numeric);
      continue;
    }

    throw new Error(
      'archiveWorkflowInstances: only COMPLETE and TERMINATED instances may be archived ' +
        `(Runnable/Suspended instances are live work). Received: ${String(value)}`,
    );
  }

  return resolved;
}

/** Summary line for the caller. Always tells the truth about what happened. */
function buildMessage(summary: {
  archived: number;
  deleted: number;
  logsMoved: number;
  logsMissing: number;
  alreadyArchived: number;
  rearchived: number;
  skippedSalvage: number;
  batches: number;
  hasMore: boolean;
  stopReason: WorkflowArchiveStopReason;
  cutoff: Date;
  archiveRoot: string;
}): string {
  const cutoffIso = summary.cutoff.toISOString();
  const parts: string[] = [];

  if (summary.archived === 0 && summary.deleted === 0) {
    parts.push(
      `No terminal workflow instances older than ${cutoffIso} were eligible for archiving`,
    );
  } else if (summary.archived === 0 && summary.alreadyArchived > 0) {
    // Resume path: everything was already on disk, only the delete was outstanding.
    parts.push(
      `Resumed an interrupted archive: ${summary.alreadyArchived} instance(s) older than ${cutoffIso} were already on disk and ${summary.deleted} were removed from the live collection`,
    );
  } else {
    parts.push(
      `Archived ${summary.archived} terminal workflow instance(s) older than ${cutoffIso} to ${summary.archiveRoot} ` +
        `in ${summary.batches} batch(es), and removed ${summary.deleted} from the live collection`,
    );
    parts.push(
      `${summary.logsMoved} log file(s) archived, ${summary.logsMissing} instance(s) had no log file (recorded in the manifest)`,
    );
    if (summary.alreadyArchived > 0) {
      parts.push(`${summary.alreadyArchived} instance(s) were already archived by an earlier run`);
    }
  }

  if (summary.rearchived > 0) {
    parts.push(
      `${summary.rearchived} instance(s) had a manifest entry with no payload on disk and were ` +
        're-archived rather than deleted',
    );
  }

  if (summary.skippedSalvage > 0) {
    parts.push(
      `${summary.skippedSalvage} instance(s) were held back because they still owe salvage work ` +
        '(their document is the only pointer to unpublished work)',
    );
  }
  if (summary.stopReason === 'salvage') {
    parts.push('the oldest page is entirely salvage-blocked, so the run stopped instead of looping');
  }
  if (summary.hasMore) {
    parts.push('more eligible instances remain — run again to continue');
  }

  return `${parts.join('. ')}.`;
}

function recomputeTotals(
  manifest: IArchiveBucketManifest,
  bucketDir?: string,
): IArchiveBucketManifest['totals'] {
  const ids = Object.keys(manifest.instances);
  let logsArchived = 0;
  for (const id of ids) {
    if (manifest.instances[id]?.l === 1) logsArchived += 1;
  }
  const bytes = manifest.parts.reduce((total, part) => {
    if (!part || part.missing) return total;
    if (bucketDir && !fs.existsSync(nodePath.join(bucketDir, part.file))) return total;
    return total + (Number(part.bytes) || 0);
  }, 0);

  return {
    instances: ids.length,
    logsArchived,
    logsMissing: ids.length - logsArchived,
    bytes,
  };
}

function relativeBucketPath(definitionId: string, bucket: string): string {
  const parts = parseWorkflowDefinitionId(definitionId);
  return [parts.nameSpace, parts.name, parts.version, bucket].join('/');
}

function relativeBucketPathFromDirs(archiveRoot: string, bucketDir: string): string {
  return nodePath
    .relative(archiveRoot, bucketDir)
    .split(nodePath.sep)
    .filter(Boolean)
    .join('/');
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.filter(Boolean))];
}

/**
 * Coerce a boolean that may have arrived as a string (YAML service_invoke
 * interpolates `${input.flag}` into "true"/"false").
 *
 * Anything unrecognised falls back to `fallback` rather than defaulting to
 * `true`: for `dryRun` the safe default is `false` and the caller decides, and
 * for `verify` the caller passes `true` explicitly.
 */
export function coerceBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalised = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(normalised)) return true;
    if (['false', '0', 'no', 'n', 'off', ''].includes(normalised)) return false;
  }
  return fallback;
}

function clampInt(value: number, min: number, max: number): number {
  const numeric = Math.trunc(Number(value));
  if (!Number.isFinite(numeric)) return min;
  return Math.min(Math.max(numeric, min), max);
}

/** Best-effort provider version for the manifest (never throws). */
function readWorkflowEsVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return String(require('@reactorynet/workflow-es/package.json').version || 'unknown');
  } catch {
    return 'unknown';
  }
}
