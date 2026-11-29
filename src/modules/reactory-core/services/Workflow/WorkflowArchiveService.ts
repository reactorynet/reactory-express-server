/**
 * WorkflowArchiveService — Ticket C: purge workflow archives older than N days.
 *
 * WHY A SERVICE AND NOT `rm -rf`
 * ------------------------------
 * Recursive deletion through a shell with a configurable root is precisely where
 * a path bug becomes data loss. Every deletion here goes through
 * `assertSafeBucketPath` (inside the archive root, at least four segments deep,
 * not a symlink, not a protected name) and `deleteTreeContents`, which walks the
 * tree itself and unlinks symlinks instead of following them. No shell, no
 * interpolation, no `-rf`.
 *
 * THE CONTRACT
 * ------------
 *   purgeArchives({ olderThanDays = 180, dryRun = true, archiveRoot?, ... })
 *
 *   - dryRun defaults to TRUE and writes nothing at all (no lock, no purge log).
 *   - The purge window MUST be strictly greater than the archive window
 *     (`assertPurgeWindow`), or the run refuses before touching the tree.
 *   - Age comes from the bucket directory name (`YYYY-MM`, UTC), not mtime.
 *   - Every bucket is recorded in `archive/purge.log.ndjson` BEFORE it is
 *     deleted, so a mistaken run is auditable after the fact.
 *   - `manifest.index.json`, the archive root, the purge log and every
 *     definition directory survive every run.
 *
 * Filesystem only — no MongoDB access.
 *
 * Registered as `core.WorkflowArchiveService@1.0.0` and driven by
 * `core.PurgeWorkflowArchives@1.0.0`.
 */

import Reactory from '@reactorynet/reactory-core';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { service } from '@reactory/server-core/application/decorators';
import { roles } from '@reactory/server-core/authentication/decorators';
import {
  BUCKET_LOCK_FILENAMES,
  DEFAULT_PURGE_OLDER_THAN_DAYS,
  PURGE_LOCK_FILENAME,
  PURGE_LOCK_STALE_AFTER_MS,
  PURGE_LOG_FILENAME,
  WorkflowArchiveRetentionError,
  appendPurgeLog,
  asBooleanParam,
  asPositiveIntegerParam,
  assertPurgeWindow,
  assertSafeBucketPath,
  computeCutoff,
  deleteTreeContents,
  emptyDeleteResult,
  formatBytes,
  isArchiveLockStale,
  measureTree,
  parseArchiveLockHolder,
  readBucketManifest,
  resolveArchiveRootPath,
  resolveArchiveWindowDays,
  refreshArchiveLock,
  resolveBucketAge,
  scanArchiveBuckets,
  scanOrphanedLogDirs,
  type IArchiveBucketCandidate,
  type IDeleteTreeResult,
  type IBucketAge,
} from './archiveRetention';

const SERVICE_ID = 'core.WorkflowArchiveService@1.0.0';

/**
 * A `${...}` template that the workflow engine could not resolve is delivered
 * verbatim. Treat it as "not supplied" for OPTIONAL parameters — never as a
 * literal path or number. (Required parameters stay strict: `olderThanDays`
 * still throws on anything that is not a positive integer.)
 */
function optionalParam(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text || /^\$\{[^}]+\}$/.test(text)) return undefined;
  return text;
}

export interface IPurgeArchivesParams {
  /**
   * Delete archive buckets whose data is older than this many days.
   * Default 180 (6 months). MUST be strictly greater than the archive window.
   */
  olderThanDays?: number | string;
  /** Report only. Default TRUE — a destructive purge must be opted into. */
  dryRun?: boolean | string;
  /** Absolute archive root. Defaults to `<REACTORY_DATA>/workflows/archive`. */
  archiveRoot?: string;
  /**
   * Also delete `catalog/<ns>/<name>/<ver>/logs/` directories that have no YAML
   * definition AND whose newest log is older than the cutoff. Default FALSE:
   * a live-but-temporarily-unregistered definition would lose its logs.
   */
  purgeOrphanedLiveLogs?: boolean | string;
  /**
   * The archive workflow's own window, in days. Defaults to
   * `REACTORY_WORKFLOW_ARCHIVE_DAYS` (30). Exists so the assertion can see the
   * configured archive window.
   *
   * An override may RAISE the effective window but never lower it: the effective
   * value is `max(override, env ?? default)` (R1). Lowering it would switch off
   * the C1 assertion with the very parameter that documents "raising it can only
   * make the purge more careful".
   */
  archiveWindowDays?: number | string;
  /**
   * Entries removed between two lock heartbeats DURING a deletion. Default 500
   * (`deleteTreeContents`).
   *
   * Exposed because the in-deletion heartbeat is the one that keeps a lock alive
   * through a single large bucket, and a test cannot demonstrate it without
   * either writing 500 files or lowering this. Production never sets it.
   */
  heartbeatEvery?: number | string;
}

export interface IPurgeBucketRecord {
  /** Bucket path relative to the archive root (`ns/name/ver/2026-10`). */
  bucket: string;
  absolutePath: string;
  /** `YYYY-MM` when the directory name parsed, otherwise null. */
  bucketMonth: string | null;
  /** Where the age came from. `mtime` means a legacy/hand-placed directory. */
  ageSource: 'name' | 'mtime';
  /** End of the bucket's month (UTC) or its mtime for legacy directories. */
  effectiveDate: string;
  ageDays: number;
  bytes: number;
  files: number;
  instanceCount: number | null;
  archivedAt: string | null;
  /**
   * `would-delete` / `deleted` are clean outcomes.
   * `partially-deleted` means the deletion STARTED and did not finish: some files
   * are already gone and cannot be put back. It is never reported as `skipped`
   * (which means nothing was touched).
   * `skipped` means a guard refused before any byte was removed.
   */
  status: 'would-delete' | 'deleted' | 'partially-deleted' | 'skipped';
  /** Bytes actually removed (0 for would-delete / skipped). */
  bytesRemoved: number;
  /** Files actually removed. */
  filesRemoved: number;
  /** For `skipped` (why the guard refused) or `partially-deleted` (what failed). */
  skippedReason?: string;
  /** Per-path failures from a partial deletion. */
  failures?: Array<{ path: string; error: string }>;
}

export interface IPurgeOrphanedLogRecord {
  /** Path relative to the workflow catalog. */
  path: string;
  absolutePath: string;
  /** `ns.name@ver` the logs belong to. */
  workflowId: string;
  bytes: number;
  files: number;
  newestMtime: string | null;
  status: 'would-delete' | 'deleted' | 'partially-deleted' | 'skipped';
  skippedReason?: string;
}

export interface IPurgeArchivesResult {
  success: boolean;
  message: string;
  dryRun: boolean;
  /** Cutoff instant (UTC ISO). Buckets whose data ends before it are eligible. */
  cutoff: string;
  olderThanDays: number;
  archiveWindowDays: number;
  /** Resolved, symlink-free archive root actually used. */
  archiveRoot: string;
  /** Eligible buckets (would-delete / deleted / skipped-with-reason). */
  buckets: IPurgeBucketRecord[];
  /** Total bytes of the buckets that are / would be removed. */
  bytes: number;
  /** Oldest / newest effective date among those buckets. */
  oldest: string | null;
  newest: string | null;
  deletedBuckets: number;
  deletedBytes: number;
  /**
   * Buckets whose deletion STARTED and did not finish. Non-zero means bytes were
   * removed that cannot be restored, so `success` is false even though the run
   * completed. Never folded into `skipped`.
   */
  partiallyDeletedBuckets: number;
  /** Bytes actually removed from those buckets. */
  partiallyDeletedBytes: number;
  skipped: Array<{ path: string; reason: string }>;
  /** Non-fatal problems worth surfacing (partial deletions, registry unavailable). */
  warnings: string[];
  orphanedLiveLogs: {
    requested: boolean;
    dirs: IPurgeOrphanedLogRecord[];
    bytes: number;
    deletedDirs: number;
    deletedBytes: number;
    /**
     * Whether the workflow registry could be read. "Orphaned" is decided against
     * it (R3); when it is unavailable nothing is swept and `warning` says why.
     */
    registry: { available: boolean; registeredCount: number; error?: string };
  };
  /** Audit trail file (`<archiveRoot>/purge.log.ndjson`). */
  purgeLog: string;
  lock: { acquired: boolean; path: string };
  durationMs: number;
}

@service({
  id: SERVICE_ID,
  nameSpace: 'core',
  name: 'WorkflowArchiveService',
  version: '1.0.0',
  description:
    'Filesystem retention for workflow archives: lists and (optionally) deletes archive buckets older than a configurable window. dryRun defaults to true.',
  serviceType: 'workflow',
  secondaryTypes: ['maintenance', 'filesystem'],
})
class WorkflowArchiveService {
  private context: Reactory.Server.IReactoryContext;

  constructor(_props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: any): void {
    try {
      this.context?.log?.(`[WorkflowArchive] ${message}`, meta || {}, level, SERVICE_ID);
    } catch {
      /* logging must never break a workflow step */
    }
  }

  /**
   * Read-only preview. Same report as `purgeArchives({ dryRun: true })` and it
   * can never delete: the dry-run flag is forced.
   */
  @roles(['ADMIN', 'SYSTEM'])
  async listArchives(params: IPurgeArchivesParams = {}): Promise<IPurgeArchivesResult> {
    return this.purgeArchives({ ...(params || {}), dryRun: true });
  }

  /**
   * Purge archive buckets older than `olderThanDays`.
   *
   * Throws `WorkflowArchiveRetentionError` (refusing before any deletion) when:
   *  - the purge window is not strictly greater than the archive window,
   *  - the archive root escapes `<REACTORY_DATA>/workflows`,
   *  - another purge run holds the lock.
   */
  @roles(['ADMIN', 'SYSTEM'])
  async purgeArchives(params: IPurgeArchivesParams = {}): Promise<IPurgeArchivesResult> {
    const startedAt = Date.now();
    const input = params || {};

    const dryRun = asBooleanParam(input.dryRun, 'dryRun', true);
    const olderThanDays =
      input.olderThanDays === undefined || input.olderThanDays === null || input.olderThanDays === ''
        ? DEFAULT_PURGE_OLDER_THAN_DAYS
        : asPositiveIntegerParam(input.olderThanDays, 'olderThanDays');
    const archiveWindowDays = resolveArchiveWindowDays(optionalParam(input.archiveWindowDays));
    const purgeOrphanedLiveLogs = asBooleanParam(
      input.purgeOrphanedLiveLogs,
      'purgeOrphanedLiveLogs',
      false,
    );
    // #169 R1 — cadence of the heartbeat INSIDE a bucket/orphan deletion. Absent
    // means "keep deleteTreeContents' own default"; it exists so a test can prove
    // the in-deletion refresh is wired, which is the case that protects a single
    // large bucket (buckets are named after the cutoff month, so a first run or a
    // backfill puts all older history in one bucket).
    const heartbeatEveryRaw = optionalParam(input.heartbeatEvery);
    const heartbeatEvery = heartbeatEveryRaw
      ? asPositiveIntegerParam(heartbeatEveryRaw, 'heartbeatEvery')
      : undefined;

    // C1 — refuse BEFORE resolving paths or touching the tree.
    assertPurgeWindow(olderThanDays, archiveWindowDays);

    // C3 — path-traversal guard. Also refuses `/`, `../../` and symlink escapes.
    const resolved = resolveArchiveRootPath({ archiveRoot: optionalParam(input.archiveRoot) });
    const now = new Date();
    const cutoff = computeCutoff(olderThanDays, now);
    const purgeLogPath = path.join(resolved.archiveRoot, PURGE_LOG_FILENAME);
    const lockPath = path.join(resolved.archiveRoot, PURGE_LOCK_FILENAME);

    const emptyResult = (message: string): IPurgeArchivesResult => ({
      success: true,
      message,
      dryRun,
      cutoff: cutoff.toISOString(),
      olderThanDays,
      archiveWindowDays,
      archiveRoot: resolved.archiveRoot,
      buckets: [],
      bytes: 0,
      oldest: null,
      newest: null,
      deletedBuckets: 0,
      deletedBytes: 0,
      partiallyDeletedBuckets: 0,
      partiallyDeletedBytes: 0,
      skipped: [],
      warnings: [],
      orphanedLiveLogs: {
        requested: purgeOrphanedLiveLogs,
        dirs: [],
        bytes: 0,
        deletedDirs: 0,
        deletedBytes: 0,
        registry: { available: true, registeredCount: 0 },
      },
      purgeLog: purgeLogPath,
      lock: { acquired: false, path: lockPath },
      durationMs: Date.now() - startedAt,
    });

    if (!fs.existsSync(resolved.archiveRoot)) {
      // Nothing to purge. Do not create the tree: a dry run must not write, and a
      // real run with no archive root has nothing to do.
      return emptyResult(
        `No archive root at ${resolved.archiveRoot} — nothing to purge.`,
      );
    }

    const warnings: string[] = [];

    // ── Run lock (C6) — real runs only; a dry run writes nothing. ────────────
    let lockHeld = false;
    if (!dryRun) {
      lockHeld = this.acquirePurgeLock(lockPath, olderThanDays, warnings);
    }

    // ── Lock heartbeat (#169 item 4) ─────────────────────────────────────────
    // Staleness is decided from the lock file's mtime, so a run that takes
    // longer than PURGE_LOCK_STALE_AFTER_MS must KEEP MOVING IT FORWARD or
    // another host can take the lock over while this run is still deleting.
    // The mtime is refreshed before every bucket, and again every few hundred
    // entries INSIDE a bucket's deletion (a single bucket can be large), so the
    // run's duration is unbounded while its liveness stays observable. Only a
    // run that stopped refreshing — a crash or a kill — ages out.
    let heartbeatWarned = false;
    const heartbeat = (): void => {
      if (!lockHeld) return;
      if (refreshArchiveLock(lockPath)) return;
      if (heartbeatWarned) return;
      heartbeatWarned = true;
      warnings.push(
        `Could not refresh the purge lock at ${lockPath}. Another run may take it over; ` +
          'inspect the archive root before treating this run as exclusive.',
      );
    };

    const buckets: IPurgeBucketRecord[] = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    let deletedBuckets = 0;
    let deletedBytes = 0;
    let partiallyDeletedBuckets = 0;
    let partiallyDeletedBytes = 0;

    try {
      const scan = scanArchiveBuckets(resolved.archiveRoot);
      for (const ignoredEntry of scan.ignored) {
        skipped.push({ path: ignoredEntry.relativePath, reason: ignoredEntry.reason });
      }

      for (const candidate of scan.buckets) {
        // #169 item 4 — refresh the run lock before touching this bucket.
        heartbeat();

        const outcome = this.evaluateBucket({
          candidate,
          cutoff,
          now,
          dryRun,
          archiveRoot: resolved.archiveRoot,
          purgeLogPath,
          olderThanDays,
          onHeartbeat: heartbeat,
          heartbeatEvery,
        });

        if (!outcome) continue; // not older than the cutoff — never touched

        buckets.push(outcome.record);
        if (outcome.record.status === 'deleted') {
          deletedBuckets += 1;
          deletedBytes += outcome.record.bytesRemoved;
        }
        if (outcome.record.status === 'partially-deleted') {
          partiallyDeletedBuckets += 1;
          partiallyDeletedBytes += outcome.record.bytesRemoved;
          warnings.push(
            `PARTIAL DELETION: ${outcome.record.bucket} — ${outcome.record.bytesRemoved} byte(s) removed before ` +
              `the deletion stopped (${outcome.record.skippedReason || 'unknown error'}). Those bytes are gone; ` +
              'inspect the bucket and the purge log before re-running.',
          );
        }
        if (outcome.record.status === 'skipped') {
          skipped.push({
            path: outcome.record.bucket,
            reason: outcome.record.skippedReason || 'skipped',
          });
        }
      }

      // ── C4 — orphaned live logs (opt-in only) ─────────────────────────────
      const orphaned: IPurgeArchivesResult['orphanedLiveLogs'] = {
        requested: purgeOrphanedLiveLogs,
        dirs: [],
        bytes: 0,
        deletedDirs: 0,
        deletedBytes: 0,
        registry: { available: true, registeredCount: 0 },
      };

      if (purgeOrphanedLiveLogs) {
        const registry = await this.readWorkflowRegistry();
        orphaned.registry = registry.summary;

        if (!registry.available) {
          // R3 — "orphaned" is decided against the registry. Without it we cannot
          // tell a live code workflow (no YAML, still registered) from a dead
          // one, and guessing deletes run history that cannot be restored.
          warnings.push(
            `Orphaned live log sweep skipped: the workflow registry could not be read ` +
              `(${registry.summary.error || 'unknown error'}). Nothing was deleted — orphan status cannot be ` +
              'determined without it.',
          );
        } else {
          const candidates = scanOrphanedLogDirs(resolved.catalogRoot, cutoff, {
            isRegistered: registry.isRegistered,
          });

          for (const orphan of candidates) {
            heartbeat();

            const record: IPurgeOrphanedLogRecord = {
              path: orphan.relativePath,
              absolutePath: orphan.logsPath,
              workflowId: orphan.workflowId,
              bytes: orphan.bytes,
              files: orphan.files,
              newestMtime: orphan.newestMtime,
              status: dryRun ? 'would-delete' : 'deleted',
            };

            if (!dryRun) {
              const refusal = this.guardOrphanLogDir(orphan.logsPath, resolved.catalogRoot, registry.isRegistered);
              if (refusal) {
                record.status = 'skipped';
                record.skippedReason = refusal;
                skipped.push({ path: record.path, reason: refusal });
              } else {
                appendPurgeLog(purgeLogPath, {
                  type: 'orphaned-logs',
                  bucket: orphan.relativePath,
                  workflowId: orphan.workflowId,
                  instanceCount: null,
                  bytes: orphan.bytes,
                  archivedAt: null,
                  files: orphan.files,
                  newestMtime: orphan.newestMtime,
                  deletedAt: new Date().toISOString(),
                  cutoff: cutoff.toISOString(),
                  olderThanDays,
                });

                const removed = deleteTreeContents(orphan.logsPath, undefined, {
                  onHeartbeat: heartbeat,
                  // #169 R1 — same in-deletion refresh as a bucket: an orphaned log
                  // directory can hold thousands of files.
                  heartbeatEvery,
                });
                if (removed.failures.length === 0) {
                  try {
                    fs.rmdirSync(orphan.logsPath);
                    orphaned.deletedDirs += 1;
                    orphaned.deletedBytes += removed.bytes;
                  } catch (error) {
                    removed.failures.push({
                      path: orphan.logsPath,
                      error: (error as Error)?.message || String(error),
                    });
                  }
                }

                if (removed.failures.length > 0) {
                  record.status = 'partially-deleted';
                  record.skippedReason = removed.failures[0].error;
                  warnings.push(
                    `PARTIAL DELETION: orphaned logs ${orphan.relativePath} — ${removed.bytes} byte(s) removed ` +
                      `before the deletion stopped (${removed.failures[0].error}).`,
                  );
                }
              }
            }

            if (record.status !== 'skipped') orphaned.bytes += orphan.bytes;
            orphaned.dirs.push(record);
          }
        }
      }

      // ── Summary ───────────────────────────────────────────────────────────
      const eligible = buckets.filter((bucket) => bucket.status !== 'skipped');
      const bytes = eligible.reduce((total, bucket) => total + bucket.bytes, 0);
      const effectiveDates = eligible
        .map((bucket) => bucket.effectiveDate)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const oldest = effectiveDates.length > 0 ? effectiveDates[0] : null;
      const newest = effectiveDates.length > 0 ? effectiveDates[effectiveDates.length - 1] : null;

      const durationMs = Date.now() - startedAt;

      if (!dryRun) {
        appendPurgeLog(purgeLogPath, {
          type: 'run',
          dryRun: false,
          archiveRoot: resolved.archiveRoot,
          cutoff: cutoff.toISOString(),
          olderThanDays,
          archiveWindowDays,
          bucketsExamined: scan.buckets.length,
          bucketsDeleted: deletedBuckets,
          bytesDeleted: deletedBytes,
          bucketsPartiallyDeleted: partiallyDeletedBuckets,
          bytesPartiallyDeleted: partiallyDeletedBytes,
          orphanedLogDirsDeleted: orphaned.deletedDirs,
          orphanedLogBytesDeleted: orphaned.deletedBytes,
          purgeOrphanedLiveLogs,
          warnings,
          startedAt: new Date(startedAt).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs,
        });
      }

      const summary = {
        bucketCount: eligible.length,
        bytes,
        deletedBuckets,
        deletedBytes,
        partiallyDeletedBuckets,
        partiallyDeletedBytes,
        cutoff,
        orphaned,
      };
      const message = this.describe(dryRun, summary);

      // A partial deletion is not a success: bytes are gone and cannot be restored,
      // so the caller (and the workflow step) must see the failure explicitly.
      const success = partiallyDeletedBuckets === 0 &&
        !(orphaned.dirs || []).some((dir) => dir.status === 'partially-deleted');

      this.log(dryRun ? 'info' : success ? 'warn' : 'error', message, {
        archiveRoot: resolved.archiveRoot,
        cutoff: cutoff.toISOString(),
        buckets: eligible.length,
        bytes,
        partiallyDeletedBuckets,
        orphanedLogDirs: orphaned.dirs.length,
        warnings,
      });

      return {
        success,
        message,
        dryRun,
        cutoff: cutoff.toISOString(),
        olderThanDays,
        archiveWindowDays,
        archiveRoot: resolved.archiveRoot,
        buckets,
        bytes,
        oldest,
        newest,
        deletedBuckets,
        deletedBytes,
        partiallyDeletedBuckets,
        partiallyDeletedBytes,
        skipped,
        warnings,
        orphanedLiveLogs: orphaned,
        purgeLog: purgeLogPath,
        lock: { acquired: lockHeld, path: lockPath },
        durationMs,
      };
    } finally {
      if (lockHeld) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* the lock is advisory; a leftover file is reported on the next run */
        }
      }
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * Decide one bucket's fate. Returns null when the bucket is younger than the
   * cutoff (it is then not even reported as a candidate).
   */
  private evaluateBucket(args: {
    candidate: IArchiveBucketCandidate;
    cutoff: Date;
    now: Date;
    dryRun: boolean;
    archiveRoot: string;
    purgeLogPath: string;
    olderThanDays: number;
    /** Keeps the run lock fresh while a large bucket is being deleted. */
    onHeartbeat?: () => void;
    /** Entries between heartbeats inside the deletion. Default 500. */
    heartbeatEvery?: number;
  }): { record: IPurgeBucketRecord } | null {
    const {
      candidate,
      cutoff,
      now,
      dryRun,
      archiveRoot,
      purgeLogPath,
      olderThanDays,
      onHeartbeat,
      heartbeatEvery,
    } = args;

    let age: IBucketAge;
    try {
      age = resolveBucketAge(candidate.bucketPath, cutoff, now);
    } catch (error) {
      this.log('warn', `Could not determine the age of ${candidate.relativePath}: ${(error as Error)?.message}`, {
        bucket: candidate.relativePath,
      });
      return {
        record: {
          bucket: candidate.relativePath,
          absolutePath: candidate.bucketPath,
          bucketMonth: null,
          ageSource: 'mtime',
          effectiveDate: new Date(0).toISOString(),
          ageDays: -1,
          bytes: 0,
          files: 0,
          bytesRemoved: 0,
          filesRemoved: 0,
          instanceCount: null,
          archivedAt: null,
          status: 'skipped',
          skippedReason: `unreadable: ${(error as Error)?.message || String(error)}`,
        },
      };
    }

    if (!age.olderThanCutoff) return null;

    if (age.ageSource === 'mtime') {
      // C2: only legacy/hand-placed directories reach this. Say so — mtime is not
      // an authoritative record and the operator should know the age was guessed.
      this.log(
        'warn',
        `Archive directory ${candidate.relativePath} does not parse as YYYY-MM; using filesystem mtime ` +
          `(${age.effectiveDate.toISOString()}) as its age.`,
        { bucket: candidate.relativePath, ageSource: age.ageSource },
      );
    }

    const measured = measureTree(candidate.bucketPath);
    const manifest = readBucketManifest(candidate.bucketPath);
    if (manifest.found && !manifest.parsed) {
      this.log('warn', `manifest.json in ${candidate.relativePath} could not be parsed: ${manifest.error}`, {
        bucket: candidate.relativePath,
      });
    }

    const record: IPurgeBucketRecord = {
      bucket: candidate.relativePath,
      absolutePath: candidate.bucketPath,
      bucketMonth: age.bucketMonth,
      ageSource: age.ageSource,
      effectiveDate: age.effectiveDate.toISOString(),
      ageDays: age.ageDays,
      bytes: measured.bytes,
      files: measured.files,
      bytesRemoved: 0,
      filesRemoved: 0,
      instanceCount: manifest.instanceCount,
      archivedAt: manifest.archivedAt,
      status: dryRun ? 'would-delete' : 'deleted',
    };

    // C6 — never race an archive run writing into this bucket.
    const lockFile = BUCKET_LOCK_FILENAMES.find((name) =>
      fs.existsSync(path.join(candidate.bucketPath, name)),
    );
    if (lockFile) {
      record.status = 'skipped';
      record.skippedReason = `bucket holds ${lockFile}; an archive run may be writing it`;
      return { record };
    }

    if (dryRun) return { record };

    // R2 — a guard refusal (nothing touched) and a failure partway through the
    // deletion are DIFFERENT outcomes and must not share a status. `progress` is
    // mutated by the walk, so even a throw leaves us knowing what was removed.
    const progress: IDeleteTreeResult = emptyDeleteResult();
    let guardRefused = false;

    try {
      // Re-validate immediately before deleting; never trust the scan alone.
      const guard = assertSafeBucketPath(candidate.bucketPath, archiveRoot);

      // C3.1 — record the deletion BEFORE the bytes are gone.
      appendPurgeLog(purgeLogPath, {
        type: 'bucket',
        bucket: guard.relativePath,
        instanceCount: manifest.instanceCount,
        bytes: measured.bytes,
        archivedAt: manifest.archivedAt,
        bucketMonth: age.bucketMonth,
        ageSource: age.ageSource,
        files: measured.files,
        deletedAt: new Date().toISOString(),
        cutoff: cutoff.toISOString(),
        olderThanDays,
      });

      // #169 R1. `onHeartbeat` refreshes the run lock, and `heartbeatEvery` keeps
      // it firing DURING this walk rather than only between buckets. A single
      // bucket is unbounded in size, so without this the lock could be taken over
      // mid-delete.
      deleteTreeContents(guard.bucketPath, progress, { onHeartbeat, heartbeatEvery });

      if (progress.failures.length === 0) {
        try {
          fs.rmdirSync(guard.bucketPath);
        } catch (error) {
          progress.failures.push({
            path: guard.bucketPath,
            error: (error as Error)?.message || String(error),
          });
        }
      }
    } catch (error) {
      const reason = (error as Error)?.message || String(error);
      if (progress.files === 0 && progress.directories === 0) {
        // Nothing was removed: this really was a refusal (a guard) or an
        // unreadable bucket. Report it as skipped, with no bytes claimed.
        guardRefused = true;
        record.status = 'skipped';
        record.skippedReason = reason;
        this.log('error', `Refusing to delete ${candidate.relativePath}: ${reason}`, {
          bucket: candidate.relativePath,
        });
      } else {
        progress.failures.push({ path: candidate.bucketPath, error: reason });
      }
    }

    record.bytesRemoved = progress.bytes;
    record.filesRemoved = progress.files;

    if (progress.failures.length > 0) {
      // Bytes are already gone and there is no recycle bin. Say so, in the
      // record and in the run's message, and let `success` go false.
      record.status = 'partially-deleted';
      record.failures = progress.failures;
      record.skippedReason = progress.failures[0].error;
      this.log(
        'error',
        `PARTIAL deletion of ${candidate.relativePath}: ${progress.files} file(s), ${progress.bytes} byte(s) ` +
          `removed before it stopped (${progress.failures[0].error}).`,
        { bucket: candidate.relativePath, failures: progress.failures.length },
      );
    } else if (!guardRefused) {
      record.status = 'deleted';
    }

    return { record };
  }

  /**
   * Re-check an orphaned `logs` directory immediately before deleting it: it
   * must still be exactly `<catalog>/<ns>/<name>/<ver>/logs`, still a real
   * directory, and its definition must STILL not be registered or present as
   * YAML (re-checked here because the scan's answer may be minutes old).
   */
  private guardOrphanLogDir(
    logsPath: string,
    catalogRoot: string,
    isRegistered: (workflowId: string) => boolean,
  ): string | null {
    const relative = path.relative(path.resolve(catalogRoot), path.resolve(logsPath));
    const segments = relative.split(path.sep).filter(Boolean);

    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return 'logs directory is outside the workflow catalog';
    }
    if (segments.length !== 4 || segments[segments.length - 1] !== 'logs') {
      return 'logs directory is not at catalog/<namespace>/<name>/<version>/logs';
    }

    const stats = fs.lstatSync(logsPath);
    if (stats.isSymbolicLink()) return 'logs directory is a symbolic link';
    if (!stats.isDirectory()) return 'logs path is not a directory';

    // R3 — a definition that has been (re)registered since the scan is live.
    const workflowId = `${segments[0]}.${segments[1]}@${segments[2]}`;
    if (isRegistered(workflowId)) {
      return `${workflowId} is registered in the workflow registry; its logs are live`;
    }

    const versionDir = path.dirname(logsPath);
    const definitionPresent = fs
      .readdirSync(versionDir, { withFileTypes: true })
      .some((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name));
    if (definitionPresent) return 'a YAML definition appeared in the version directory';

    const realLogs = fs.realpathSync(logsPath);
    const realCatalog = fs.realpathSync(catalogRoot);
    const realRelative = path.relative(realCatalog, realLogs);
    if (
      !realRelative ||
      realRelative === '..' ||
      realRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelative)
    ) {
      return 'logs directory resolves outside the workflow catalog';
    }

    return null;
  }

  /**
   * Human-readable summary.
   *
   * R2 — this must never say "no buckets were found" (or claim a clean delete)
   * for a run that removed some bytes and then stopped. Partial deletions are
   * named separately, with the bytes actually removed.
   */
  private describe(
    dryRun: boolean,
    summary: {
      bucketCount: number;
      bytes: number;
      deletedBuckets: number;
      deletedBytes: number;
      partiallyDeletedBuckets: number;
      partiallyDeletedBytes: number;
      cutoff: Date;
      orphaned: IPurgeArchivesResult['orphanedLiveLogs'];
    },
  ): string {
    const { bucketCount, bytes, deletedBuckets, deletedBytes, partiallyDeletedBuckets, partiallyDeletedBytes, cutoff, orphaned } = summary;

    const partialNote = partiallyDeletedBuckets > 0
      ? ` WARNING: ${partiallyDeletedBuckets} bucket(s) were PARTIALLY deleted (${formatBytes(partiallyDeletedBytes)} removed) — ` +
        'those bytes are gone and the buckets are incomplete; inspect the purge log.'
      : '';

    const lines: string[] = [];

    if (dryRun) {
      lines.push(
        `Dry run: ${bucketCount} archive bucket(s) (${formatBytes(bytes)}) older than ${cutoff.toISOString()} ` +
        'would be deleted; nothing was deleted.',
      );
    } else if (deletedBuckets > 0) {
      lines.push(
        `Deleted ${deletedBuckets} archive bucket(s), ${formatBytes(deletedBytes)}, older than ${cutoff.toISOString()}.`,
      );
    } else if (partiallyDeletedBuckets === 0) {
      lines.push(`No archive buckets older than ${cutoff.toISOString()} were found.`);
    }

    if (partiallyDeletedBuckets > 0 && deletedBuckets === 0) {
      lines.push(
        `${partiallyDeletedBuckets} archive bucket(s) could not be fully deleted ` +
        `(${formatBytes(partiallyDeletedBytes)} removed).`,
      );
    }

    if (orphaned.requested) {
      const orphanCount = orphaned.dirs.length;
      const orphanPartial = orphaned.dirs.filter((dir) => dir.status === 'partially-deleted').length;
      const orphanState = dryRun
        ? 'would be deleted'
        : `${orphaned.deletedDirs} removed${orphanPartial > 0 ? `, ${orphanPartial} partially deleted` : ''}`;
      lines.push(`Orphaned live log directories: ${orphanCount} (${formatBytes(orphaned.bytes)}) ${orphanState}.`);
      if (!orphaned.registry.available) {
        lines.push('Orphaned-live-log sweep skipped: the workflow registry could not be read.');
      }
    }

    lines.push(partialNote.trim());

    return lines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * Take the run lock, tolerating a STALE one.
   *
   * A crash between `openSync` and `unlinkSync` used to block every later run
   * until a human removed the file. The lock records its pid, so a lock whose
   * process is gone is taken over (and the takeover is reported). A lock whose
   * process is alive — or whose pid cannot be parsed — still refuses.
   *
   * A lock is only taken over on PROOF of death (`isArchiveLockStale`): it has
   * not been refreshed for PURGE_LOCK_STALE_AFTER_MS, or it names this host with
   * a pid that no longer exists. A live run keeps refreshing it (#169 item 4), so
   * "old" now means "abandoned", not "long-running".
   */
  private acquirePurgeLock(lockPath: string, olderThanDays: number, warnings: string[]): boolean {
    const write = (): void => {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({
            pid: process.pid,
            host: os.hostname(),
            startedAt: new Date().toISOString(),
            olderThanDays,
          })}\n`,
        );
      } finally {
        fs.closeSync(fd);
      }
    };

    try {
      write();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }

    // Something already holds the lock. Take it over ONLY on proof of death; see
    // `isArchiveLockStale`. An empty file (a live run between open and write) or a
    // foreign host's pid must refuse, not be stolen.
    const holder = parseArchiveLockHolder(this.readLockBody(lockPath));
    const lockAgeMs = this.lockAgeMs(lockPath);
    const stale = isArchiveLockStale({ holder, lockAgeMs, hostname: os.hostname() });

    if (!stale) {
      const who = holder?.host && holder?.pid
        ? `pid ${holder.pid} on ${holder.host}`
        : holder?.pid
          ? `pid ${holder.pid} (host not recorded)`
          : 'an unreadable or empty lock file';
      throw new WorkflowArchiveRetentionError(
        'PURGE_LOCKED',
        `Refusing to purge: ${lockPath} is held by ${who}. A purge must not overlap another purge over the ` +
          `same tree. It is only taken over automatically when it is older than ` +
          `${Math.round(PURGE_LOCK_STALE_AFTER_MS / 60000)} minute(s) or names this host with a dead pid. ` +
          'Inspect that file before removing it by hand.',
      );
    }

    warnings.push(
      `Removed a stale purge lock at ${lockPath} (age ${Math.round(lockAgeMs / 1000)}s; ` +
        `${holder?.pid ? `holder pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ''}` : 'no readable holder'}).`,
    );
    this.log('warn', `Taking over a stale purge lock at ${lockPath}`, { holder, lockAgeMs });
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* another process may have removed it first; the open below decides */
    }

    try {
      write();
      return true;
    } catch (error) {
      throw new WorkflowArchiveRetentionError(
        'PURGE_LOCKED',
        `Refusing to purge: ${lockPath} is held and could not be taken over (${(error as Error)?.message}). ` +
          'Inspect that file before retrying.',
      );
    }
  }

  /** Raw lock body. Unreadable is reported as null, never thrown. */
  private readLockBody(lockPath: string): string | null {
    try {
      return fs.readFileSync(lockPath, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Age of the lock FILE, in ms — i.e. time since its last HEARTBEAT.
   *
   * The holder refreshes the mtime as it works (`refreshArchiveLock`), so this
   * is not "how long has this run been going" but "how long has it been silent"
   * — which is what makes a run of arbitrary duration safe to hold the lock for.
   * Unlike `startedAt` in the body, an mtime cannot be forged or left blank by a
   * crash mid-write.
   */
  private lockAgeMs(lockPath: string): number {
    try {
      return Math.max(0, Date.now() - fs.statSync(lockPath).mtime.getTime());
    } catch {
      // Vanished between EEXIST and stat: treat as brand new so the retry decides.
      return 0;
    }
  }

  /**
   * Read the set of registered workflow ids (`ns.name@ver`) for R3.
   *
   * Sourced from `core.ReactoryWorkflowService@1.0.0.getWorkflowRegistry()`,
   * which reads the runner's in-memory registration — code workflows included.
   *
   * ASYNC, because the real method is: `ReactoryWorkflowService.getWorkflowRegistry`
   * returns `Promise<IWorkflowRegistryResponse>`. An earlier version refused when
   * it saw a promise, which meant the production path ALWAYS reported the registry
   * as unavailable and the C4 sweep could never run — the tests only passed because
   * the mock returned synchronously. `purgeArchives` is already async, so await it.
   *
   * When the registry still cannot be read (service absent, empty, or it throws) the
   * sweep is refused — nothing deleted — and the reason is surfaced: "orphaned"
   * cannot be decided without it.
   */
  private async readWorkflowRegistry(): Promise<{
    available: boolean;
    isRegistered: (workflowId: string) => boolean;
    summary: { available: boolean; registeredCount: number; error?: string };
  }> {
    try {
      const service = (this.context as any)?.getService?.('core.ReactoryWorkflowService@1.0.0');
      if (!service || typeof service.getWorkflowRegistry !== 'function') {
        return {
          available: false,
          isRegistered: () => true,
          summary: {
            available: false,
            registeredCount: 0,
            error: 'core.ReactoryWorkflowService@1.0.0 is not available on this context',
          },
        };
      }

      const registry = await service.getWorkflowRegistry();

      const workflows: any[] = Array.isArray(registry?.workflows) ? registry.workflows : [];
      if (workflows.length === 0) {
        return {
          available: false,
          isRegistered: () => true,
          summary: { available: false, registeredCount: 0, error: 'the workflow registry is empty' },
        };
      }

      const ids = new Set<string>();
      workflows.forEach((workflow) => {
        const id = workflow?.id ||
          (workflow?.nameSpace && workflow?.name && workflow?.version
            ? `${workflow.nameSpace}.${workflow.name}@${workflow.version}`
            : null);
        if (id) ids.add(String(id));
      });

      return {
        available: true,
        isRegistered: (workflowId: string) => ids.has(workflowId),
        summary: { available: true, registeredCount: ids.size },
      };
    } catch (error) {
      return {
        available: false,
        isRegistered: () => true,
        summary: {
          available: false,
          registeredCount: 0,
          error: (error as Error)?.message || String(error),
        },
      };
    }
  }

  // ── Service lifecycle ─────────────────────────────────────────────────────

  async onStartup(): Promise<any> {
    this.log('info', 'WorkflowArchiveService ready (purge defaults to a dry run).');
    return Promise.resolve(true);
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    this.context = context;
    return true;
  }
}

export default WorkflowArchiveService;
