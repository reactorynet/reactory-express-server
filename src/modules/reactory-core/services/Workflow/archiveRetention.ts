/**
 * Workflow archive retention helpers (Ticket C).
 *
 * The archive workflow (Ticket B) moves MongoDB workflow instances onto disk as
 * *buckets*:
 *
 *     <REACTORY_DATA>/workflows/archive/<ns>/<name>/<ver>/<YYYY-MM>/
 *
 * This module owns every decision the purge makes about such a tree. It is
 * deliberately free of Reactory context/service plumbing so the dangerous parts
 * (window ordering, path validation, age derivation, recursive deletion) can be
 * unit-tested against a throwaway directory.
 *
 * Two clocks
 * ----------
 *   archive workflow : 30 days   (MongoDB -> disk)   DEFAULT_ARCHIVE_WINDOW_DAYS
 *   purge workflow   : 180 days  (disk  -> deleted) DEFAULT_PURGE_OLDER_THAN_DAYS
 *
 * The purge window MUST be strictly greater than the archive window, otherwise
 * it deletes archives the archive workflow has not yet produced a replacement
 * for. `assertPurgeWindow` is that assertion and it is not optional.
 *
 * Age
 * ---
 * Age is taken from the DATE ENCODED IN THE BUCKET NAME, not from `mtime`.
 * `mtime` is changed by copy, rsync, restore-from-backup and any tool that
 * touches the tree, so a restored archive would look brand new and be retained
 * forever. Only directories whose name does not parse as `YYYY-MM`
 * (legacy/hand-placed) fall back to `mtime`, and the caller logs that.
 *
 * Nothing here talks to MongoDB. Filesystem only.
 */

import fs from 'fs';
import path from 'path';

/** Archive workflow window (`MongoDB -> disk`). Overridable with REACTORY_WORKFLOW_ARCHIVE_DAYS. */
export const DEFAULT_ARCHIVE_WINDOW_DAYS = 30;
/** Purge workflow window (`disk -> deleted`). Must be > the archive window. */
export const DEFAULT_PURGE_OLDER_THAN_DAYS = 180;
/** Environment key that configures the archive workflow's window (in days). */
export const ARCHIVE_WINDOW_ENV_KEY = 'REACTORY_WORKFLOW_ARCHIVE_DAYS';

/** A bucket directory name is the UTC month it holds: `2026-10`. */
export const BUCKET_MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

/**
 * `<ns>/<name>/<ver>/<YYYY-MM>` — anything shallower is a definition directory
 * (or the archive root itself) and must never be deleted.
 */
export const MIN_BUCKET_DEPTH = 4;

export const MANIFEST_FILENAME = 'manifest.json';
export const MANIFEST_INDEX_FILENAME = 'manifest.index.json';
export const PURGE_LOG_FILENAME = 'purge.log.ndjson';
export const PURGE_LOCK_FILENAME = '.purge.lock';
/** Lock files an in-progress archive run may hold inside a bucket (Ticket C6). */
export const BUCKET_LOCK_FILENAMES = ['.lock', '.archive.lock'];

/**
 * How long a run lock may stay SILENT before it is definitely abandoned.
 *
 * This is a heartbeat bound, NOT a maximum run duration (#169 item 4). The
 * holder refreshes the lock's mtime as it works (`refreshArchiveLock`), so a
 * purge of arbitrary length keeps its own lock alive; what expires is a run that
 * stopped refreshing — i.e. a crashed or killed one. One hour is well above the
 * cost of a single bucket, and matching the workflow's own `metadata.timeout`
 * keeps the two numbers recognisable.
 */
export const PURGE_LOCK_STALE_AFTER_MS = 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Error codes carried by `WorkflowArchiveRetentionError`. */
export type WorkflowArchiveRetentionErrorCode =
  | 'PURGE_WINDOW_NOT_GREATER'
  | 'INVALID_PARAMETER'
  | 'PATH_GUARD'
  | 'BUCKET_GUARD'
  | 'PURGE_LOCKED';

/**
 * A refusal. Every `PATH_GUARD` / `BUCKET_GUARD` / `PURGE_WINDOW_NOT_GREATER`
 * throw happens *before* a single byte is deleted — the service never catches
 * these and continues.
 */
export class WorkflowArchiveRetentionError extends Error {
  public readonly code: WorkflowArchiveRetentionErrorCode;

  constructor(code: WorkflowArchiveRetentionErrorCode, message: string) {
    super(message);
    this.name = 'WorkflowArchiveRetentionError';
    this.code = code;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Parameter coercion
//
// `service_invoke` renders every template value as a string, so a workflow that
// passes `dryRun: ${input.dryRun}` delivers "true"/"false" and `olderThanDays`
// arrives as "180". Coerce explicitly — and never let an unparseable value fall
// back to the destructive default by accident.
// ─────────────────────────────────────────────────────────────────────────────

export function asBooleanParam(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(text)) return false;
  throw new WorkflowArchiveRetentionError(
    'INVALID_PARAMETER',
    `Invalid value for ${name}: "${String(value)}". Expected a boolean (true/false).`,
  );
}

export function asPositiveIntegerParam(value: unknown, name: string): number {
  if (value === undefined || value === null || value === '') {
    throw new WorkflowArchiveRetentionError(
      'INVALID_PARAMETER',
      `${name} is required and must be a positive integer number of days.`,
    );
  }
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new WorkflowArchiveRetentionError(
      'INVALID_PARAMETER',
      `Invalid value for ${name}: "${String(value)}". Expected a positive whole number of days.`,
    );
  }
  return parsed;
}

/**
 * Resolve the archive workflow's window: `max(explicit override, env ?? default)`.
 *
 * ONE SOURCE OF TRUTH (follow-up #169 / item 3). Both sides of the archive
 * pipeline resolve the window through THIS function:
 *
 *   - the archiver (`workflow/ArchiveManager/WorkflowArchiveService.ts`,
 *     i.e. `core.ArchiveWorkflowRuns@1.0.0`), and
 *   - the purge (`services/Workflow/WorkflowArchiveService.ts`,
 *     `core.PurgeWorkflowArchives@1.0.0`), whose `assertPurgeWindow` compares the
 *     purge window against it.
 *
 * They must never disagree: if the archiver believed a wider window than the
 * purge did, the purge would delete buckets the archiver is still writing. Hence
 * one implementation, imported by the other, and NOT two copies that happen to
 * agree today.
 *
 * The override may only make the check STRICTER (**raise-only clamp**). If a
 * caller could lower it, `archiveWindowDays: 1` with `olderThanDays: 2` would
 * pass the C1 assertion and the purge would delete last month's bucket — the
 * assertion it is supposed to be governed by would be switched off by the very
 * parameter that documents "raising it can only make the purge more careful".
 * The same clamp makes the ARCHIVER more conservative: an explicit
 * `olderThanDays` below the configured window archives less, never more.
 *
 * The value that governs is the ONE RUNNING CONFIGURATION (`env`), or the
 * built-in default when that is unset. An override above it wins; an override
 * below it is ignored (and reported back to the caller, who can see the
 * effective value in `archiveWindowDays` on the result).
 *
 * An UNRESOLVED workflow template (`${input.olderThanDays}` when the step has no
 * default) is "not supplied": it must fall through to the env rather than fail
 * the run or become NaN. `service_invoke` renders every value as a string, so
 * this is a real production shape, not a test corner.
 */
export function resolveArchiveWindowDays(override?: unknown): number {
  const raw = process.env[ARCHIVE_WINDOW_ENV_KEY];
  const configured =
    raw === undefined || String(raw).trim() === ''
      ? DEFAULT_ARCHIVE_WINDOW_DAYS
      : asPositiveIntegerParam(raw, ARCHIVE_WINDOW_ENV_KEY);

  const text = override === undefined || override === null ? '' : String(override).trim();
  if (text === '' || text.includes('${')) {
    return configured;
  }

  return Math.max(asPositiveIntegerParam(text, 'archiveWindowDays'), configured);
}

// ─────────────────────────────────────────────────────────────────────────────
// C1 — the two clocks
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Refuse a purge window that is not strictly greater than the archive window.
 *
 * Load-bearing: `olderThanDays: 30` with an archive window of 30 would delete a
 * month of archives as they are written, and `olderThanDays: 3` would delete
 * data that has not been reclaimed from the live set at all.
 */
export function assertPurgeWindow(olderThanDays: number, archiveWindowDays: number): void {
  if (!Number.isFinite(olderThanDays) || !Number.isFinite(archiveWindowDays)) {
    throw new WorkflowArchiveRetentionError(
      'INVALID_PARAMETER',
      `Cannot compare purge window (${olderThanDays}) with archive window (${archiveWindowDays}): both must be numbers.`,
    );
  }
  if (olderThanDays <= archiveWindowDays) {
    throw new WorkflowArchiveRetentionError(
      'PURGE_WINDOW_NOT_GREATER',
      `Refusing to purge: olderThanDays (${olderThanDays}) must be strictly greater than the archive window ` +
        `(${archiveWindowDays} days). The purge deletes what the archive workflow wrote; a window at or below ` +
        `the archive window would delete archives before the live data they represent has been reclaimed. ` +
        `Use a larger olderThanDays (default ${DEFAULT_PURGE_OLDER_THAN_DAYS}) or fix ${ARCHIVE_WINDOW_ENV_KEY}.`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// C6 — the run lock
//
// A purge must never overlap another purge over the same tree. An existing
// `.purge.lock` is therefore REFUSED by default; it is only taken over when this
// side can PROVE the holder is gone. There are exactly two proofs:
//
//   1. the lock has not been refreshed for PURGE_LOCK_STALE_AFTER_MS (1 h). The
//      holder touches the file as it works (`refreshArchiveLock`), so this is a
//      heartbeat bound: a run of ANY duration keeps its lock alive, and only a
//      run that stopped refreshing (crashed / killed) ages out. Before #169 the
//      bound measured total run length, which let a purge that legitimately ran
//      longer than an hour be taken over while it was still deleting, or
//   2. the lock names THIS host and its pid no longer exists.
//
// Everything else refuses, including the two cases that used to be taken over by
// mistake:
//
//   - an EMPTY or unparseable lock file. That is the window every live run passes
//     through between `open('wx')` and `write()`; stealing it lets two purges run
//     at once. It is recovered by the age bound instead.
//   - a lock from ANOTHER HOST (a replica sharing REACTORY_DATA). `kill(pid, 0)`
//     can only see this machine's process table, so a foreign pid proves nothing;
//     it is recovered by the age bound instead.
//
// The `host` field is what makes (2) sound. Locks written before it existed have
// no host, so a dead-looking pid alone is NOT proof — they are aged out.
// ─────────────────────────────────────────────────────────────────────────────

/** Body of a `.purge.lock` file. Every field is optional: the file can be caught mid-write. */
export interface IArchiveLockHolder {
  pid?: number | null;
  /** `os.hostname()` of the writer. Absent in locks written before host was recorded. */
  host?: string | null;
  startedAt?: string | null;
  olderThanDays?: number;
}

/** Parse a lock body. Returns null when the file is empty or not JSON. */
export function parseArchiveLockHolder(raw: string | null | undefined): IArchiveLockHolder | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as IArchiveLockHolder;
  } catch {
    return null;
  }
}

export interface IArchiveLockStalenessInput {
  holder: IArchiveLockHolder | null;
  /**
   * Time since the holder last REFRESHED the lock, in ms — i.e. `now - mtime`.
   * Because the holder touches the file while it works, this is "time since the
   * last heartbeat", not "time since acquisition".
   */
  lockAgeMs: number;
  staleAfterMs?: number;
  /** Host of the process asking, for the same-host pid check. */
  hostname: string;
  /** Pid liveness probe. Injected so the same-host path is testable. */
  isAlive?: (pid: number) => boolean;
}

/** True only when an existing lock can be PROVEN abandoned. See the block comment above. */
export function isArchiveLockStale(input: IArchiveLockStalenessInput): boolean {
  const staleAfterMs = input.staleAfterMs ?? PURGE_LOCK_STALE_AFTER_MS;
  const isAlive = input.isAlive ?? isProcessAlive;

  // (1) Heartbeat bound. Definitive: a run that has not refreshed its lock for
  // the whole bound is no longer running (the holder touches the file as it
  // works). This is also the only recovery for an empty/foreign lock, which is
  // why it must come first.
  if (Number.isFinite(input.lockAgeMs) && input.lockAgeMs > staleAfterMs) return true;

  // (2) Same host + observed pid. Only a pid we can actually see may prove death.
  const holder = input.holder;
  const pid = holder?.pid;
  const host = holder?.host;
  if (
    host &&
    host === input.hostname &&
    typeof pid === 'number' &&
    Number.isFinite(pid) &&
    pid > 0
  ) {
    return !isAlive(pid);
  }

  // Everything else — empty file, unparseable body, missing pid, no host recorded,
  // or another host's lock inside the bound — cannot be proven dead here.
  return false;
}

/**
 * Is a process alive on THIS host?
 *
 * Mirrored from #167's `ArchiveManager/archiveIo.isProcessAlive` so the two locks
 * behave identically; unify the implementations once both land.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Refresh a held lock's mtime — the purge's heartbeat (#169 item 4).
 *
 * Staleness is decided from the lock file's mtime (see `isArchiveLockStale`), so
 * a long run must move that mtime forward as it works or another host may decide
 * it is abandoned and take the lock over while this run is still deleting. The
 * mtime is touched rather than the BODY rewritten: a rewrite passes through a
 * truncated/empty window, and an empty lock is deliberately not stealable, so a
 * concurrent reader would be forced to refuse for the duration of the write.
 *
 * Returns false when the file could not be touched — it was removed (the normal
 * release path) or the filesystem refused the update. It never throws mid-run.
 *
 * It does NOT detect a takeover (review S1 on #170). A takeover unlinks the lock
 * and recreates a file at the SAME path (`openSync(lockPath, 'wx')`), so a stale
 * holder's heartbeat would keep refreshing the NEW holder's lock and return
 * `true` — the "Could not refresh the purge lock" warning therefore cannot be
 * relied on to fire after a takeover. Detecting that needs a per-run token in the
 * lock body, compared before each heartbeat and before release. Not required for
 * #169 item 4 because a takeover now needs an hour without a heartbeat, but the
 * docstring must not claim a detection that does not happen.
 */
export function refreshArchiveLock(lockPath: string, now: Date = new Date()): boolean {
  try {
    fs.utimesSync(lockPath, now, now);
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// C2 — age
// ─────────────────────────────────────────────────────────────────────────────

/** UTC cutoff: `now - olderThanDays`. Never local time (bucket names are UTC). */
export function computeCutoff(olderThanDays: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - olderThanDays * DAY_MS);
}

export interface IBucketMonth {
  year: number;
  /** 1-12 */
  month: number;
  /** `YYYY-MM`, the exact directory name. */
  key: string;
  /** First instant of the month, UTC. */
  startUtc: Date;
  /** Last millisecond of the month, UTC. */
  endUtc: Date;
}

/** Parse `2026-10` → month window. Returns null for anything that is not a bucket name. */
export function parseBucketMonth(name: string): IBucketMonth | null {
  const match = BUCKET_MONTH_PATTERN.exec(String(name ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const startMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
  const endMs = Date.UTC(year, month, 1, 0, 0, 0, 0) - 1;
  return {
    year,
    month,
    key: `${match[1]}-${match[2]}`,
    startUtc: new Date(startMs),
    endUtc: new Date(endMs),
  };
}

export interface IBucketAge {
  /** `name` when the directory name parsed as YYYY-MM, `mtime` for legacy dirs. */
  ageSource: 'name' | 'mtime';
  bucketMonth: string | null;
  /** The instant the bucket's data is considered to end (month end UTC, or mtime). */
  effectiveDate: Date;
  /** Whole days between the effective date and the cutoff's reference "now". */
  ageDays: number;
  /** True when the bucket's data ends before the cutoff. */
  olderThanCutoff: boolean;
}

/**
 * Derive a bucket's age.
 *
 * A `YYYY-MM` bucket is old when the WHOLE month it holds is older than the
 * cutoff (`endUtc < cutoff`). Using the month end rather than the month start
 * keeps the newest bucket alive for the extra days it legitimately holds data.
 */
export function resolveBucketAge(
  bucketPath: string,
  cutoff: Date,
  now: Date = new Date(),
): IBucketAge {
  const name = path.basename(bucketPath);
  const month = parseBucketMonth(name);

  if (month) {
    return {
      ageSource: 'name',
      bucketMonth: month.key,
      effectiveDate: month.endUtc,
      ageDays: Math.floor((now.getTime() - month.startUtc.getTime()) / DAY_MS),
      olderThanCutoff: month.endUtc.getTime() < cutoff.getTime(),
    };
  }

  // C2 fallback: a legacy / hand-placed directory has no date in its name, so
  // fall back to filesystem mtime — but to the NEWEST mtime in the tree, not the
  // directory's own. A directory's mtime only moves when an entry is added,
  // removed or renamed, NOT when a file inside it is rewritten, so a legacy
  // directory holding a file written an hour ago would otherwise be aged from
  // an unchanged directory stamp and purged while it still holds fresh data.
  // `max(dir mtime, newest file mtime)` keeps fresh content alive, which is what
  // the C2 rationale ("restored → looks new → retained") promises.
  const stats = fs.statSync(bucketPath);
  const newestContent = newestMtime(bucketPath);
  const effectiveMs = Math.max(
    stats.mtime.getTime(),
    newestContent ? newestContent.getTime() : Number.NEGATIVE_INFINITY,
  );
  const effectiveDate = new Date(effectiveMs);

  return {
    ageSource: 'mtime',
    bucketMonth: null,
    effectiveDate,
    ageDays: Math.floor((now.getTime() - effectiveMs) / DAY_MS),
    olderThanCutoff: effectiveMs < cutoff.getTime(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// C3 — path validation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve `target` to a real path even when it (or some of its parents) do not
 * exist yet: realpath the nearest existing ancestor and re-append the rest. This
 * is what makes a symlinked parent visible to the guard before anything is
 * created or deleted.
 */
export function realpathOfNearestExisting(target: string): string {
  const absolute = path.resolve(target);
  const missing: string[] = [];
  let cursor = absolute;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }

  let real: string;
  try {
    real = fs.realpathSync(cursor);
  } catch {
    real = cursor;
  }
  return missing.length > 0 ? path.join(real, ...missing) : real;
}

export interface IResolvedArchiveRoot {
  /** Absolute, symlink-resolved archive root. */
  archiveRoot: string;
  /** Absolute, symlink-resolved `<REACTORY_DATA>/workflows`. */
  workflowsRoot: string;
  /** Absolute, symlink-resolved `<REACTORY_DATA>/workflows/archive` — the only legal base. */
  archiveBase: string;
  /** Absolute, symlink-resolved `<REACTORY_DATA>/workflows/catalog`. */
  catalogRoot: string;
  /** The raw value the caller supplied (or the default). */
  requested: string;
}

/**
 * Validate a configurable archive root.
 *
 * ALLOW-LIST, not deny-list. Archive buckets are written to exactly one place —
 * `<REACTORY_DATA>/workflows/archive` — so the resolved root must be that
 * directory or a directory inside it. Refuses everything else, including:
 *  - `/`, `../../`, and a symlink whose target escapes the workflows tree;
 *  - `<REACTORY_DATA>/workflows` itself (a 4-deep scan there reads
 *    `catalog/<ns>/<name>/<ver>` as "buckets" — every definition directory);
 *  - its live siblings `catalog`, `schedules`, `config`, `reactory` (each holds
 *    4-deep directories that would age out through the legacy mtime fallback).
 *
 * A deny-list cannot express this: `workflows/schedules` is neither `workflows`
 * nor `catalog`, and deleting it is exactly as destructive as deleting the
 * catalog. The PR's own rationale — "a purge rooted outside the workflows tree
 * could delete live data" — is equally true inside it.
 */
export function resolveArchiveRootPath(
  params: { archiveRoot?: string; dataRoot?: string } = {},
): IResolvedArchiveRoot {
  const dataRoot = String(params.dataRoot ?? process.env.REACTORY_DATA ?? '').trim();
  if (!dataRoot) {
    throw new WorkflowArchiveRetentionError(
      'PATH_GUARD',
      'Cannot validate the archive root: REACTORY_DATA is not set. Set REACTORY_DATA to the Reactory data directory.',
    );
  }

  const workflowsRootRequested = path.resolve(dataRoot, 'workflows');
  if (!fs.existsSync(workflowsRootRequested)) {
    throw new WorkflowArchiveRetentionError(
      'PATH_GUARD',
      `Cannot validate the archive root: the workflows directory does not exist (${workflowsRootRequested}).`,
    );
  }
  const workflowsRoot = fs.realpathSync(workflowsRootRequested);
  const archiveBase = realpathOfNearestExisting(path.join(workflowsRoot, 'archive'));
  const catalogRoot = realpathOfNearestExisting(path.join(workflowsRoot, 'catalog'));

  const requestedRaw = params.archiveRoot === undefined || params.archiveRoot === null
    ? ''
    : String(params.archiveRoot).trim();
  const requested = requestedRaw || archiveBase;
  const archiveRoot = realpathOfNearestExisting(requested);

  const relation = path.relative(archiveBase, archiveRoot);
  const outsideArchiveBase =
    relation === '..' ||
    relation.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relation);

  if (outsideArchiveBase) {
    throw new WorkflowArchiveRetentionError(
      'PATH_GUARD',
      `Refusing to use archiveRoot "${requested}" (resolved: ${archiveRoot}): archive buckets live under ` +
        `${archiveBase}, so the archive root must be that directory or a directory inside it. ` +
        `A purge rooted anywhere else under ${workflowsRoot} (the catalog, schedules, config) would delete live data.`,
    );
  }

  // An archive root that exists but is not a directory cannot be scanned, and a
  // later `appendFileSync` into it would fail mid-run. Refuse up front.
  if (fs.existsSync(archiveRoot) && !fs.statSync(archiveRoot).isDirectory()) {
    throw new WorkflowArchiveRetentionError(
      'PATH_GUARD',
      `Refusing to use archiveRoot "${requested}": it exists but is not a directory.`,
    );
  }

  return { archiveRoot, workflowsRoot, archiveBase, catalogRoot, requested };
}

export interface IBucketPathCheck {
  bucketPath: string;
  relativePath: string;
  segments: string[];
}

/**
 * Per-bucket validation, repeated immediately before deletion (never trust the
 * scan alone — the tree may have changed since it was listed).
 *
 * Refuses: outside the archive root, shallower than MIN_BUCKET_DEPTH segments,
 * the archive root itself, a symlink (anywhere on the path), a non-directory, and
 * the protected names from C3.4.
 */
export function assertSafeBucketPath(bucketPath: string, archiveRoot: string): IBucketPathCheck {
  const root = path.resolve(archiveRoot);
  const absolute = path.resolve(bucketPath);
  const relativePath = path.relative(root, absolute);

  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    throw new WorkflowArchiveRetentionError(
      'BUCKET_GUARD',
      `Refusing to delete "${absolute}": it is not inside the archive root (${root}).`,
    );
  }

  const segments = relativePath.split(path.sep).filter(Boolean);
  if (segments.length < MIN_BUCKET_DEPTH) {
    throw new WorkflowArchiveRetentionError(
      'BUCKET_GUARD',
      `Refusing to delete "${relativePath}": a bucket must be ${MIN_BUCKET_DEPTH} levels deep ` +
        '(<namespace>/<name>/<version>/<YYYY-MM>). That path is a definition directory or the archive root.',
    );
  }

  const base = segments[segments.length - 1];
  if ([MANIFEST_INDEX_FILENAME, PURGE_LOG_FILENAME, PURGE_LOCK_FILENAME].includes(base)) {
    throw new WorkflowArchiveRetentionError(
      'BUCKET_GUARD',
      `Refusing to delete "${relativePath}": ${base} is a protected file.`,
    );
  }

  const stats = fs.lstatSync(absolute);
  if (stats.isSymbolicLink()) {
    throw new WorkflowArchiveRetentionError(
      'BUCKET_GUARD',
      `Refusing to delete "${relativePath}": the bucket is a symbolic link.`,
    );
  }
  if (!stats.isDirectory()) {
    throw new WorkflowArchiveRetentionError(
      'BUCKET_GUARD',
      `Refusing to delete "${relativePath}": expected a directory.`,
    );
  }

  // Resolve the whole path: a symlinked ancestor could otherwise point the walk
  // outside the archive root even though the lexical path looks contained.
  const realBucket = fs.realpathSync(absolute);
  const realRoot = fs.realpathSync(root);
  const realRelative = path.relative(realRoot, realBucket);
  if (
    !realRelative ||
    realRelative === '..' ||
    realRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRelative)
  ) {
    throw new WorkflowArchiveRetentionError(
      'BUCKET_GUARD',
      `Refusing to delete "${relativePath}": it resolves outside the archive root (${realBucket}).`,
    );
  }

  return { bucketPath: absolute, relativePath, segments };
}

// ─────────────────────────────────────────────────────────────────────────────
// Scanning and measuring
// ─────────────────────────────────────────────────────────────────────────────

export interface IArchiveBucketCandidate {
  /** Absolute path to the bucket directory. */
  bucketPath: string;
  /** Path relative to the archive root, `/`-free — stable for reports and logs. */
  relativePath: string;
  namespace: string;
  definitionName: string;
  version: string;
  /** Directory name (`2026-10`, or something legacy). */
  bucketName: string;
}

export interface IIgnoredEntry {
  relativePath: string;
  reason: string;
}

export interface IArchiveScan {
  buckets: IArchiveBucketCandidate[];
  ignored: IIgnoredEntry[];
}

const isDotEntry = (name: string): boolean => name.startsWith('.');

/**
 * Enumerate bucket directories: exactly `<root>/<ns>/<name>/<ver>/<leaf>`.
 *
 * The walk is depth-bounded rather than generic on purpose: it can never descend
 * into a bucket and mistake an instance directory for an archive bucket. Symlinks
 * are skipped (never followed) and reported.
 */
export function scanArchiveBuckets(archiveRoot: string): IArchiveScan {
  const buckets: IArchiveBucketCandidate[] = [];
  const ignored: IIgnoredEntry[] = [];

  const directories = (parent: string, relative: string): fs.Dirent[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch (error) {
      ignored.push({
        relativePath: relative,
        reason: `unreadable: ${(error as Error)?.message || String(error)}`,
      });
      return [];
    }

    return entries.filter((entry) => {
      if (isDotEntry(entry.name)) return false;
      if (entry.isSymbolicLink()) {
        ignored.push({ relativePath: path.join(relative, entry.name), reason: 'symbolic link' });
        return false;
      }
      return entry.isDirectory();
    });
  };

  for (const ns of directories(archiveRoot, '')) {
    for (const definition of directories(path.join(archiveRoot, ns.name), ns.name)) {
      for (const version of directories(path.join(archiveRoot, ns.name, definition.name), path.join(ns.name, definition.name))) {
        const versionDir = path.join(archiveRoot, ns.name, definition.name, version.name);
        const versionRelative = path.join(ns.name, definition.name, version.name);

        for (const leaf of directories(versionDir, versionRelative)) {
          buckets.push({
            bucketPath: path.join(versionDir, leaf.name),
            relativePath: path.join(versionRelative, leaf.name),
            namespace: ns.name,
            definitionName: definition.name,
            version: version.name,
            bucketName: leaf.name,
          });
        }
      }
    }
  }

  return { buckets, ignored };
}

export interface ITreeMeasurement {
  bytes: number;
  files: number;
}

/** Total size of the regular files under `root`. Symlinks are not followed. */
export function measureTree(root: string): ITreeMeasurement {
  let bytes = 0;
  let files = 0;

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* a file that vanished mid-scan contributes 0 */
        }
      }
    }
  };

  walk(root);
  return { bytes, files };
}

/** Newest mtime under `root` (used to age legacy directories and log folders). */
export function newestMtime(root: string): Date | null {
  let newest: number | null = null;

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        const mtime = fs.statSync(full).mtime.getTime();
        if (newest === null || mtime > newest) newest = mtime;
      } catch {
        /* ignore */
      }
    }
  };

  walk(root);
  return newest === null ? null : new Date(newest);
}

export interface IBucketManifestFacts {
  found: boolean;
  parsed: boolean;
  instanceCount: number | null;
  archivedAt: string | null;
  declaredBytes: number | null;
  error?: string;
}

const firstFiniteNumber = (...values: unknown[]): number | null => {
  for (const value of values) {
    const num = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(num)) return num;
  }
  return null;
};

const firstIsoString = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string' || typeof value === 'number') {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
      return String(value);
    }
  }
  return null;
};

/**
 * Read `manifest.json` for the audit record. Deliberately tolerant: Ticket B
 * owns the manifest shape, and a malformed manifest must not block a purge that
 * the operator asked for — the service logs the problem and measures the tree.
 */
export function readBucketManifest(bucketPath: string): IBucketManifestFacts {
  const manifestPath = path.join(bucketPath, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return { found: false, parsed: false, instanceCount: null, archivedAt: null, declaredBytes: null };
  }

  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = raw.trim() === '' ? {} : JSON.parse(raw);
    const instances = (manifest as any)?.instances;

    return {
      found: true,
      parsed: true,
      instanceCount: firstFiniteNumber(
        (manifest as any)?.instanceCount,
        (manifest as any)?.count,
        (manifest as any)?.totalInstances,
        Array.isArray(instances) ? instances.length : undefined,
      ),
      archivedAt: firstIsoString(
        (manifest as any)?.archivedAt,
        (manifest as any)?.archivedAtUtc,
        (manifest as any)?.createdAt,
      ),
      declaredBytes: firstFiniteNumber((manifest as any)?.bytes, (manifest as any)?.totalBytes),
    };
  } catch (error) {
    return {
      found: true,
      parsed: false,
      instanceCount: null,
      archivedAt: null,
      declaredBytes: null,
      error: (error as Error)?.message || String(error),
    };
  }
}

export interface IDeleteTreeResult {
  files: number;
  directories: number;
  /** Bytes actually unlinked (the sizes of the files removed). */
  bytes: number;
  /** Absolute paths the walk could not remove, with the reason. */
  failures: Array<{ path: string; error: string }>;
}

export const emptyDeleteResult = (): IDeleteTreeResult => ({
  files: 0,
  directories: 0,
  bytes: 0,
  failures: [],
});

export interface IDeleteTreeOptions {
  /**
   * Called periodically while the tree is being removed — the purge's lock
   * heartbeat. A single bucket can hold tens of thousands of files and its
   * deletion is synchronous, so refreshing only BETWEEN buckets would leave a
   * run unprotected for as long as one large bucket takes.
   */
  onHeartbeat?: () => void;
  /** Entries removed between two heartbeats. Default 500. */
  heartbeatEvery?: number;
}

/**
 * Delete everything *inside* `target`, bottom-up, without following symlinks.
 * The target directory itself is left for the caller to remove, so the caller
 * controls the last, irreversible step.
 *
 * The accumulator is MUTATED as the walk proceeds and is returned to the caller
 * even when the walk throws, so a deletion that fails partway can report exactly
 * what it removed. Without that, an irreversible operation either claims it
 * touched nothing (a lie) or claims a clean delete (a worse lie).
 *
 * A file that cannot be unlinked does not abandon the rest of the bucket: the
 * walk records the failure, continues, and the caller decides what to report.
 *
 * `options.onHeartbeat` is invoked every `heartbeatEvery` entries (never on a
 * timer — the walk is synchronous), so a long deletion keeps its run lock fresh.
 * A heartbeat that throws must not abandon a half-finished deletion, so it is
 * swallowed here and the walk continues.
 */
export function deleteTreeContents(
  target: string,
  accumulator: IDeleteTreeResult = emptyDeleteResult(),
  options: IDeleteTreeOptions = {},
): IDeleteTreeResult {
  const heartbeatEvery =
    Number.isFinite(options.heartbeatEvery) && (options.heartbeatEvery as number) > 0
      ? Math.floor(options.heartbeatEvery as number)
      : 500;
  let touchedSinceHeartbeat = 0;

  const beat = (): void => {
    if (!options.onHeartbeat) return;
    touchedSinceHeartbeat += 1;
    if (touchedSinceHeartbeat < heartbeatEvery) return;
    touchedSinceHeartbeat = 0;
    try {
      options.onHeartbeat();
    } catch {
      /* a lock we cannot refresh is reported by its owner; keep deleting */
    }
  };

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      accumulator.failures.push({ path: dir, error: (error as Error)?.message || String(error) });
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full);
        try {
          fs.rmdirSync(full);
          accumulator.directories += 1;
        } catch (error) {
          accumulator.failures.push({ path: full, error: (error as Error)?.message || String(error) });
        }
        beat();
        continue;
      }

      let size = 0;
      try {
        size = fs.lstatSync(full).size;
      } catch {
        /* the entry may vanish between readdir and lstat; still try to unlink */
      }

      try {
        fs.unlinkSync(full);
        accumulator.files += 1;
        accumulator.bytes += size;
      } catch (error) {
        accumulator.failures.push({ path: full, error: (error as Error)?.message || String(error) });
      }
      beat();
    }
  };

  walk(target);
  return accumulator;
}

/** Append one NDJSON record. Creates the file (never truncates). */
export function appendPurgeLog(logPath: string, record: Record<string, any>): void {
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8' });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${exponent === 0 ? value : Number(value.toFixed(2))} ${units[exponent]}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// C4 — orphaned live logs (opt-in)
// ─────────────────────────────────────────────────────────────────────────────

export interface IOrphanedLogCandidate {
  /** Absolute path to the `logs` directory. */
  logsPath: string;
  /** Path relative to the workflows root, for reporting. */
  relativePath: string;
  /** `ns.name@ver` of the definition directory the logs belong to. */
  workflowId: string;
  bytes: number;
  files: number;
  newestMtime: string | null;
}

export interface IOrphanScanOptions {
  /**
   * True when `ns.name@ver` is a definition the runner currently has
   * REGISTERED — including CODE workflows, which never have a YAML file.
   *
   * Required, not optional: without it "orphaned" cannot be decided, and the
   * fail-safe answer (everything is registered → nothing is a candidate) is the
   * only answer that cannot delete a live definition's run history.
   */
  isRegistered: (workflowId: string) => boolean;
}

/**
 * Find `<workflows>/catalog/<ns>/<name>/<ver>/logs` directories that belong to a
 * definition nothing will ever archive through the workflow-driven path.
 *
 * "Orphaned" is NOT "no YAML file". Code workflows are registered from
 * TypeScript (`workflows.push(CleanCacheWorkflow.meta)`) and never have a YAML
 * file, so a YAML-only test flags EVERY live code definition — including
 * `core.CleanCacheWorkflow`, the very example the first draft of the docs gave
 * as "no longer has a YAML file". A directory is orphaned only when BOTH hold:
 *
 *   1. `ns.name@ver` is NOT in the workflow registry (no code definition and no
 *      registered YAML definition), and
 *   2. its version directory holds no `.yaml`/`.yml` file.
 *
 * `logs` must be exactly four levels below `catalog`. A readable version
 * directory that still holds a definition is never a candidate, whatever its age.
 */
export function scanOrphanedLogDirs(
  catalogRoot: string,
  cutoff: Date,
  options: IOrphanScanOptions,
): IOrphanedLogCandidate[] {
  const candidates: IOrphanedLogCandidate[] = [];
  if (!fs.existsSync(catalogRoot)) return candidates;

  const directories = (parent: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(parent, { withFileTypes: true }).filter(
        (entry) => !isDotEntry(entry.name) && entry.isDirectory() && !entry.isSymbolicLink(),
      );
    } catch {
      return [];
    }
  };

  for (const ns of directories(catalogRoot)) {
    for (const definition of directories(path.join(catalogRoot, ns.name))) {
      for (const version of directories(path.join(catalogRoot, ns.name, definition.name))) {
        const versionDir = path.join(catalogRoot, ns.name, definition.name, version.name);
        const logsPath = path.join(versionDir, 'logs');

        let logStats: fs.Stats;
        try {
          logStats = fs.lstatSync(logsPath);
        } catch {
          continue;
        }
        if (!logStats.isDirectory() || logStats.isSymbolicLink()) continue;

        // R3 — a REGISTERED definition is live, whether it was loaded from YAML
        // or registered from code. Code workflows never have a YAML file, so the
        // registry check must come first or every code definition is "orphaned".
        const workflowId = `${ns.name}.${definition.name}@${version.name}`;
        if (options.isRegistered(workflowId)) continue;

        let hasDefinition = false;
        try {
          hasDefinition = fs
            .readdirSync(versionDir, { withFileTypes: true })
            .some(
              (entry) =>
                entry.isFile() && /\.ya?ml$/i.test(entry.name),
            );
        } catch {
          // An unreadable version directory cannot prove the definition is gone.
          hasDefinition = true;
        }
        if (hasDefinition) continue;

        const newest = newestMtime(logsPath);
        if (newest === null || newest.getTime() >= cutoff.getTime()) continue;

        const measured = measureTree(logsPath);
        candidates.push({
          logsPath,
          relativePath: path.relative(catalogRoot, logsPath),
          workflowId,
          bytes: measured.bytes,
          files: measured.files,
          newestMtime: newest.toISOString(),
        });
      }
    }
  }

  return candidates;
}
