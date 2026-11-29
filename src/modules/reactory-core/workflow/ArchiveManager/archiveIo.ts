/**
 * Filesystem primitives for the workflow archive.
 *
 * Everything here is deliberately boring and stream-based:
 *
 *  - NDJSON is written one line at a time through a gzip stream, so a batch of
 *    full instance documents (each embedding its `executionPointers`, ~65 KB)
 *    never has to be held in memory as one string.
 *  - `verifyNdjsonGz` re-opens what was just written and proves it can be read
 *    back. The archive service deletes from MongoDB ONLY after that passes.
 *  - JSON manifests are written to a temp file and renamed, so an interrupted
 *    write cannot leave a half-written manifest that a later run would parse as
 *    authoritative.
 *
 * NOTE ON IMPORTS: this repository pins `@types/node` 10.x, which does not
 * declare the `node:` prefixed specifiers or `fs/promises`. Bare specifiers and
 * the classic callback/stream APIs are used so the archive does not add type
 * errors to the baseline (the ratchet is a merge gate here).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as readline from 'readline';
import { createHash } from 'crypto';

import {
  parseWorkflowDefinitionId,
  resolveArchivedLogSegmentPath,
} from './archivePaths';

/** Result of writing one NDJSON part. */
export interface INdjsonPartWriteResult {
  /** Absolute path of the written `.gz` file. */
  file: string;
  /** Uncompressed line count (i.e. number of instance documents written). */
  lines: number;
  /** Size of the gzip file in bytes. */
  bytes: number;
  /** SHA-256 of the gzip file. */
  sha256: string;
}

/** Result of re-reading and validating one NDJSON part. */
export interface INdjsonPartVerification {
  ok: boolean;
  /** Lines readable from the gzip. */
  lines: number;
  /** `_id` values recovered, in file order. */
  ids: string[];
  /** Why verification failed, when `ok` is false. */
  reason?: string;
}

/** True when the path exists (file or directory). */
export async function pathExists(target: string): Promise<boolean> {
  return fs.existsSync(target);
}

/** True when the path exists and is a directory. */
export async function directoryExists(target: string): Promise<boolean> {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Sub-directory names of `parent` (files are ignored).
 * Returns [] when the directory does not exist.
 */
export function listSubdirectoryNames(parent: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }

  return names.filter((name: string) => {
    try {
      return fs.statSync(path.join(parent, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

/** SHA-256 of a file, hex encoded. */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const input = fs.createReadStream(file);
    input.on('error', reject);
    input.on('end', resolve);
    input.pipe(hash);
    hash.on('error', reject);
  });
  return hash.digest('hex');
}

/**
 * Serialise `records` to newline-delimited JSON and gzip it to `file`.
 *
 * A record is written as a single line; embedded newlines inside string values
 * are escaped by `JSON.stringify`, so one line is always one document.
 *
 * @param records  Documents to write, in order.
 * @param file     Destination `.gz` path. Parent directories are created.
 */
export async function writeNdjsonGz(
  records: Array<Record<string, unknown>>,
  file: string,
): Promise<INdjsonPartWriteResult> {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const gzip = zlib.createGzip({ level: zlib.constants.Z_DEFAULT_COMPRESSION });
  const output = fs.createWriteStream(file);

  // One failure signal for the whole write. RC5: the backpressure wait below
  // used to await 'drain' with no rejection path, so an ENOSPC or zlib error
  // mid-batch left that promise pending forever — the archive run hung until the
  // workflow timeout instead of failing. Both the wait AND the final await now
  // observe this.
  let failure: Error | null = null;
  const onError = (error: Error): void => {
    failure = failure || error;
  };
  gzip.on('error', onError);
  output.on('error', onError);

  const finished = new Promise<void>((resolve) => {
    output.on('finish', resolve);
    // 'close' also fires after an error, which unblocks a caller waiting here.
    output.on('close', resolve);
  });

  gzip.pipe(output);

  let lines = 0;
  for (const record of records) {
    if (failure) throw failure;

    const line = `${JSON.stringify(record)}\n`;
    lines += 1;
    if (!gzip.write(line)) {
      // Honour backpressure: a 500-document batch is ~33 MB of JSON, so without
      // this the gzip stream would buffer the whole batch in memory. The wait is
      // raced against failure so it can never hang (RC5).
      await new Promise<void>((resolve) => {
        const settle = (): void => {
          gzip.removeListener('drain', settle);
          gzip.removeListener('error', settle);
          output.removeListener('error', settle);
          resolve();
        };
        gzip.once('drain', settle);
        gzip.once('error', settle);
        output.once('error', settle);
      });
      if (failure) throw failure;
    }
  }

  gzip.end();
  await finished;
  if (failure) throw failure;

  const stat = fs.statSync(file);
  return { file, lines, bytes: stat.size, sha256: await sha256File(file) };
}

/**
 * Re-read a gzipped NDJSON part and prove it round-trips.
 *
 * Checks, in order:
 *  1. the gzip opens and decompresses (a truncated/corrupt part fails here),
 *  2. every line parses as JSON,
 *  3. every line yields a non-empty `_id`,
 *  4. the recovered id multiset equals `expectedIds`.
 *
 * This is the gate in front of the delete. It is intentionally strict: a part
 * that cannot be read back is worthless as an archive, and deleting the source
 * rows would destroy the only copy.
 */
export async function verifyNdjsonGz(
  file: string,
  expectedIds: string[],
): Promise<INdjsonPartVerification> {
  const ids: string[] = [];
  let lines = 0;
  let parseFailure: string | null = null;

  try {
    const input = fs.createReadStream(file);
    const gunzip = zlib.createGunzip();
    const stream = input.pipe(gunzip);
    const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });

    await new Promise<void>((resolve, reject) => {
      reader.on('line', (line: string) => {
        if (!line.trim()) return;
        lines += 1;
        try {
          const parsed = JSON.parse(line);
          const id = String(parsed && parsed._id != null ? parsed._id : parsed && parsed.id != null ? parsed.id : '');
          if (!id) {
            parseFailure = `line ${lines} has no _id`;
            return;
          }
          ids.push(id);
        } catch (error) {
          parseFailure = `line ${lines} is not valid JSON: ${(error as Error).message}`;
        }
      });
      reader.on('close', () => resolve());
      reader.on('error', reject);
      stream.on('error', reject);
      input.on('error', reject);
    });
  } catch (error) {
    return {
      ok: false,
      lines,
      ids,
      reason: `part could not be decompressed: ${(error as Error).message}`,
    };
  }

  if (parseFailure) {
    return { ok: false, lines, ids, reason: parseFailure };
  }

  if (lines !== expectedIds.length) {
    return {
      ok: false,
      lines,
      ids,
      reason: `line count ${lines} does not match the ${expectedIds.length} document(s) written`,
    };
  }

  const expected = sortedCopy(expectedIds);
  const actual = sortedCopy(ids);
  for (let i = 0; i < expected.length; i += 1) {
    if (expected[i] !== actual[i]) {
      return {
        ok: false,
        lines,
        ids,
        reason: `archived id set does not match the batch (first difference: expected "${expected[i]}", found "${actual[i]}")`,
      };
    }
  }

  return { ok: true, lines, ids };
}

/**
 * Gzip one file to another. Returns the compressed size and hash.
 *
 * A zero-byte source is allowed (an empty log is still a log); the caller
 * decides whether that counts as archived.
 */
export async function gzipFile(
  source: string,
  destination: string,
): Promise<{ bytes: number; sha256: string }> {
  fs.mkdirSync(path.dirname(destination), { recursive: true });

  // Open the SOURCE first, so a missing/unreadable log fails before the
  // destination file is created. Creating the output stream first meant a failed
  // copy left a 0-byte `.gz` that the resume path would later accept as an
  // already-archived log.
  const sourceFd = fs.openSync(source, 'r');

  try {
    await new Promise<void>((resolve, reject) => {
      const input = fs.createReadStream(source, { fd: sourceFd });
      const gzip = zlib.createGzip({ level: zlib.constants.Z_DEFAULT_COMPRESSION });
      const output = fs.createWriteStream(destination);

      output.on('finish', resolve);
      output.on('error', reject);
      gzip.on('error', reject);
      input.on('error', reject);

      input.pipe(gzip).pipe(output);
    });
  } catch (error) {
    // The destination is created (and truncated) before the source is read, so a
    // failure would otherwise leave a 0-byte `.gz` that the resume path would
    // later accept as "already archived". Remove it.
    try {
      fs.unlinkSync(destination);
    } catch {
      // Already gone, or never created.
    }
    throw error;
  }

  const stat = fs.statSync(destination);
  return { bytes: stat.size, sha256: await sha256File(destination) };
}

/** Read and parse a JSON file, returning `fallback` when it is absent. */
export async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

/** Write JSON atomically (temp file + rename). */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

// ---------------------------------------------------------------------------
// Mutual exclusion (BL1)
// ---------------------------------------------------------------------------

/** What a held lock records about its holder, for stale-lock recovery. */
export interface ILockHolder {
  pid: number;
  host: string;
  startedAt: string;
  /** Free-form label, e.g. the resolved archive window. */
  note?: string;
}

export interface IAcquireLockResult {
  acquired: boolean;
  /** Absolute path of the lock file. */
  path: string;
  /** The existing holder's record, when the lock was already taken. */
  holder?: ILockHolder | null;
  /** True when a stale lock was removed and the acquisition retried. */
  recoveredStale?: boolean;
}

/**
 * How long a lock may sit untouched before it is treated as stale.
 *
 * A real run is bounded by `maxBatches` x `batchSize` plus log copying — minutes,
 * not hours — so anything older than this is a crashed process, not a live run.
 * Without an upper bound a lock left behind by a killed pod would wedge retention
 * forever, which is the failure mode `WORKFLOW_RETENTION_DAYS` exists to prevent.
 */
export const LOCK_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Grace window for a lock file that exists but has no readable holder record.
 *
 * Covers the instant between creating the file and writing its holder record.
 * Anything younger than this is presumed to be mid-acquisition, not debris — the
 * lock guards a Mongo delete, so "probably dead" is not good enough.
 */
export const LOCK_WRITE_GRACE_MS = 5_000;

/** Age of the lock file in ms, or Infinity when it cannot be stat-ed. */
function lockFileAgeMs(lockPath: string, now: number): number {
  try {
    return Math.max(0, now - fs.statSync(lockPath).mtimeMs);
  } catch {
    // Gone (someone released it) — treat as old so the retry proceeds.
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Acquire an exclusive lock file, creating it with `O_EXCL` (`wx`).
 *
 * Mirrors the purge workflow's `.purge.lock` pattern so the two mechanisms are
 * recognisable to each other: create-or-fail, JSON holder record inside, explicit
 * stale recovery. Never throws for the expected "someone else holds it" case —
 * the caller decides how to report it.
 */
export function acquireFileLock(
  lockPath: string,
  holder: Omit<ILockHolder, 'pid' | 'host' | 'startedAt'> & { startedAt?: string } = {},
  options: { staleAfterMs?: number; now?: () => number } = {},
): IAcquireLockResult {
  const now = options.now || (() => Date.now());
  const staleAfterMs = options.staleAfterMs ?? LOCK_STALE_AFTER_MS;
  const record: ILockHolder = {
    pid: process.pid,
    host: os.hostname(),
    startedAt: holder.startedAt || new Date(now()).toISOString(),
    note: holder.note,
  };

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const body = `${JSON.stringify(record)}\n`;

  /**
   * Create the lock WITH its content in one atomic step.
   *
   * `openSync('wx')` + `writeSync` leaves a window where the file exists and is
   * EMPTY. A second process reading it in that gap sees no holder, calls it stale,
   * unlinks it and takes the lock — leaving two holders, on the lock that guards a
   * Mongo delete. Writing a temp file and hard-linking it into place removes the
   * window: `linkSync` either creates the full file or fails with EEXIST.
   *
   * Falls back to exclusive-create-and-write only where hard links are
   * unavailable (some network mounts); `isLockStale` then keeps an empty lock
   * younger than the write-grace window from being treated as dead.
   */
  const attempt = (): IAcquireLockResult | null => {
    const temp = `${lockPath}.${process.pid}.${now()}.tmp`;

    try {
      fs.writeFileSync(temp, body, { flag: 'wx' });
      try {
        fs.linkSync(temp, lockPath);
        return { acquired: true, path: lockPath };
      } finally {
        try {
          fs.unlinkSync(temp);
        } catch {
          // Best effort: the link already succeeded.
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') return null;
      // Hard links unsupported / cross-device: fall back to exclusive create.
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') {
        throw error;
      }
    }

    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, body);
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, path: lockPath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      return null;
    }
  };

  const first = attempt();
  if (first) return first;

  // Held. Decide whether the holder is still alive.
  const existing = readJsonFileSync<ILockHolder | null>(lockPath, null);
  if (!isLockStale(existing, lockPath, { staleAfterMs, now: now() })) {
    return { acquired: false, path: lockPath, holder: existing };
  }

  // Stale: remove it and retry ONCE. A losing race here simply reports "held".
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Someone else recovered it first; fall through to the retry.
  }
  const second = attempt();
  if (second) return { ...second, recoveredStale: true };
  return { acquired: false, path: lockPath, holder: readJsonFileSync<ILockHolder | null>(lockPath, null) };
}

/**
 * Is an existing lock stale?
 *
 * Stale means: unreadable/empty (crashed mid-write), past the age bound, or —
 * when it names THIS host — a pid that no longer exists. A lock from another
 * host is never presumed dead by pid (we cannot see its process table); it is
 * only aged out, which the caller's bound makes safe.
 */
export function isLockStale(
  holder: ILockHolder | null,
  lockPath: string,
  options: { staleAfterMs: number; now: number },
): boolean {
  // A lock with no readable holder is USUALLY debris from a crash — but it can
  // also be a live holder mid-write. If the file is younger than the write-grace
  // window, treat it as HELD rather than deleting a lock someone just took.
  if (!holder || typeof holder !== 'object' || !holder.startedAt) {
    return lockFileAgeMs(lockPath, options.now) > LOCK_WRITE_GRACE_MS;
  }

  const startedAt = Date.parse(holder.startedAt);
  if (!Number.isFinite(startedAt)) {
    return lockFileAgeMs(lockPath, options.now) > LOCK_WRITE_GRACE_MS;
  }
  if (options.now - startedAt > options.staleAfterMs) return true;

  if (holder.host === os.hostname() && typeof holder.pid === 'number') {
    return !isProcessAlive(holder.pid);
  }

  // Another host's live-looking lock inside the age bound: assume it is running.
  return false;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** Release a lock file. Silent when it is already gone (idempotent). */
export function releaseFileLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}

/** Synchronous JSON read used by the lock path (which must not await). */
function readJsonFileSync<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Remove a file if present; never throws for a missing file. */
export async function removeFileIfPresent(file: string): Promise<void> {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Locate the gzipped archive copy of one instance log, if it exists.
 *
 * Buckets are named from the cutoffs that produced them, so the log for one
 * instance can only be in a bucket that covered its age — but a given run can
 * have been archived more than once under different cutoffs, so every bucket is
 * searched, newest name first.
 *
 * Returns `null` when the log was never archived. Callers must distinguish that
 * from "the instance never existed": B8 of the archive ticket requires the log
 * URL resolver not to collapse both cases into `null` silently.
 */
export async function findArchivedLogFile(options: {
  archiveRoot: string;
  definitionId: string;
  instanceId: string;
}): Promise<string | null> {
  const { archiveRoot, definitionId, instanceId } = options;
  if (!archiveRoot || !definitionId || !instanceId) return null;

  const { nameSpace, name, version } = parseWorkflowDefinitionId(definitionId);
  const definitionDir = path.join(archiveRoot, nameSpace, name, version);
  const buckets = listSubdirectoryNames(definitionDir).sort().reverse();

  for (const bucket of buckets) {
    const bucketDir = path.join(definitionDir, bucket);
    const candidate = archivedLogForBucket(bucketDir, instanceId);
    if (candidate) return candidate;
  }

  return null;
}

/**
 * Locate an archived instance log WITHOUT knowing its workflow definition.
 *
 * Needed by the log-URL resolver for a run that has already been deleted from
 * MongoDB: the row that carried `workflowDefinitionId` is gone, so the only way
 * to answer "does this run have a log?" is to look inside the archive itself
 * (B8 — a bare `null` must mean "no log anywhere", not "this one was archived").
 *
 * COST CONTROL (F6)
 * -----------------
 * This runs behind a USER-role query, so it must not scale with the archive:
 *
 *  - buckets come from `manifest.index.json` (one entry per bucket, no walk),
 *    with a bounded directory walk only as a fallback when there is no index;
 *  - each bucket's `manifest.json` is read ONCE and cached by (mtime, size), so
 *    a repeated lookup is a `stat`, not a JSON parse;
 *  - a bucket manifest that does not LIST the id is answered without touching
 *    `logs/` at all — that is what keeps a 12-bucket definition to 12 cached
 *    reads instead of 12 filesystem probes;
 *  - a full miss is remembered for {@link NEGATIVE_CACHE_TTL_MS}, so a client
 *    iterating ids that were never archived pays almost nothing.
 *
 * `clearArchiveLookupCaches()` exists for tests and for an operator who has just
 * restored a bucket by hand.
 */
export async function findArchivedLogFileAnywhere(options: {
  archiveRoot: string;
  instanceId: string;
}): Promise<string | null> {
  const { archiveRoot, instanceId } = options;
  if (!archiveRoot || !instanceId) return null;

  const cacheKey = `${archiveRoot}|${instanceId}`;
  const missedAt = negativeCache.get(cacheKey);
  if (missedAt !== undefined && Date.now() - missedAt < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }

  for (const bucketDir of archiveBucketDirs(archiveRoot)) {
    const candidate = archivedLogForBucket(bucketDir, instanceId);
    if (candidate) return candidate;
  }

  rememberNegative(cacheKey);
  return null;
}

/** Drop the manifest and negative caches. */
export function clearArchiveLookupCaches(): void {
  manifestCache.clear();
  negativeCache.clear();
}

/** How long a "this id has no archive" answer is trusted. */
export const NEGATIVE_CACHE_TTL_MS = 30_000;

/** Cap so an id-iterating client cannot grow the process unbounded. */
export const NEGATIVE_CACHE_MAX = 5_000;

const manifestCache = new Map<string, { mtimeMs: number; size: number; manifest: any }>();
const negativeCache = new Map<string, number>();

function rememberNegative(key: string): void {
  if (negativeCache.size >= NEGATIVE_CACHE_MAX) {
    // Cheap eviction: drop the oldest half. Exactness does not matter here; the
    // consequence of dropping an entry is one extra lookup.
    let toDrop = Math.ceil(NEGATIVE_CACHE_MAX / 2);
    for (const existing of negativeCache.keys()) {
      negativeCache.delete(existing);
      if (--toDrop <= 0) break;
    }
  }
  negativeCache.set(key, Date.now());
}

/** Bucket directories named by the root index, else a bounded walk. */
function archiveBucketDirs(archiveRoot: string): string[] {
  const fromIndex = new Set<string>();

  let index: any = null;
  try {
    const file = path.join(archiveRoot, 'manifest.index.json');
    if (fs.existsSync(file)) index = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    index = null;
  }

  if (index && index.buckets && typeof index.buckets === 'object') {
    for (const relative of Object.keys(index.buckets)) {
      fromIndex.add(path.join(archiveRoot, ...relative.split('/')));
    }
  }

  if (fromIndex.size > 0) return [...fromIndex];
  return walkBucketDirs(archiveRoot);
}

/** Read (and cache) one bucket manifest. Returns null when absent/unreadable. */
function readBucketManifest(bucketDir: string): any | null {
  const file = path.join(bucketDir, 'manifest.json');

  // ONE descriptor for the whole read: open, fstat, read, close.
  //
  // `statSync(file)` followed by `readFileSync(file)` is a check-then-use pair —
  // the file can be replaced between the two calls, so the mtime/size we cache
  // may describe different bytes than the ones we parsed. Opening once and
  // stat-ing THAT descriptor removes the window entirely.
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }

  try {
    const stat = fs.fstatSync(fd);

    const cached = manifestCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.manifest;
    }

    const manifest = JSON.parse(fs.readFileSync(fd, 'utf8'));
    manifestCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, manifest });
    return manifest;
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed; nothing to do.
    }
  }
}

/**
 * The archived log for `instanceId` inside ONE bucket.
 *
 * When the bucket has a manifest, the manifest answers "is this id here?" — so a
 * bucket that never held the id costs no filesystem probe. The file is still
 * checked before it is returned, because the manifest can outlive its payload.
 */
function archivedLogForBucket(bucketDir: string, instanceId: string): string | null {
  const manifest = readBucketManifest(bucketDir);
  if (manifest && manifest.instances && typeof manifest.instances === 'object') {
    const entry = manifest.instances[instanceId];
    // Listed, but recorded as "no log": answer without touching the filesystem.
    if (!entry || entry.l === 0) return null;
  }

  const candidate = resolveArchivedLogSegmentPath(bucketDir, instanceId, 0);
  return fs.existsSync(candidate) ? candidate : null;
}

/** Bounded depth-4 walk: <root>/<ns>/<name>/<version>/<bucket>. */
function walkBucketDirs(root: string): string[] {
  const found: string[] = [];

  const level = (dir: string, depth: number): void => {
    if (depth === 0) return;
    for (const name of listSubdirectoryNames(dir)) {
      const child = path.join(dir, name);
      if (depth === 1) {
        found.push(child);
      } else {
        level(child, depth - 1);
      }
    }
  };

  // depth 4 from the archive root lands on <ns>/<name>/<version>/<bucket>.
  level(root, 4);
  return found;
}

function sortedCopy(values: string[]): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
