/**
 * Path + naming helpers for the workflow instance archive.
 *
 * The live tree is exactly the one `InstanceResourceManager` writes:
 *
 *   <REACTORY_DATA>/workflows/catalog/<nameSpace>/<name>/<version>/
 *       <Name>.yaml
 *       logs/<instanceId>.log
 *
 * The archive mirrors it under a versioned bucket, named from the cutoff date
 * (not "now") so that re-running the same window always writes to the same
 * place:
 *
 *   <REACTORY_DATA>/workflows/archive/<nameSpace>/<name>/<version>/<YYYY-MM>/
 *       instances.ndjson.gz
 *       instances.002.ndjson.gz
 *       logs/<instanceId>.log.gz
 *       manifest.json
 *
 * These helpers are deliberately pure (no IO, no env reads) so the archive
 * service and the GraphQL log-URL resolver compute the SAME path from the same
 * inputs. Divergence between the two is what makes archived logs 404.
 */

import * as path from 'path';

/** The three coordinates encoded in a workflow definition id. */
export interface IWorkflowDefinitionParts {
  nameSpace: string;
  name: string;
  version: string;
}

/** Segment name used when a definition id cannot be parsed at all. */
export const UNKNOWN_SEGMENT = '_unknown';

/** Same sanitiser `InstanceResourceManager` applies to every path segment. */
const UNSAFE_SEGMENT = /[^a-zA-Z0-9_\-.]/g;

/** Sanitise one path segment exactly like InstanceResourceManager does. */
export function sanitisePathSegment(value: string): string {
  return String(value ?? '').replace(UNSAFE_SEGMENT, '_');
}

/**
 * Parse `nameSpace.Name@version` into its parts.
 *
 * Mirrors the parsing in `WorkflowResolver.workflowInstanceLogFileUrl`:
 * the version is everything after the LAST `@`, and the namespace is everything
 * before the FIRST `.`. Unparseable / empty ids fall back to `_unknown` so a
 * row with a corrupt `workflowDefinitionId` is archived rather than skipped.
 */
export function parseWorkflowDefinitionId(definitionId: string): IWorkflowDefinitionParts {
  const raw = String(definitionId ?? '').trim();
  if (!raw) {
    return { nameSpace: UNKNOWN_SEGMENT, name: UNKNOWN_SEGMENT, version: '0.0.0' };
  }

  const atIndex = raw.lastIndexOf('@');
  const version = atIndex !== -1 ? raw.substring(atIndex + 1) : '1.0.0';
  const withoutVersion = atIndex !== -1 ? raw.substring(0, atIndex) : raw;
  const dotIndex = withoutVersion.indexOf('.');
  const nameSpace = dotIndex !== -1 ? withoutVersion.substring(0, dotIndex) : withoutVersion;
  const name = dotIndex !== -1 ? withoutVersion.substring(dotIndex + 1) : withoutVersion;

  if (!nameSpace || !name) {
    return { nameSpace: UNKNOWN_SEGMENT, name: UNKNOWN_SEGMENT, version: version || '0.0.0' };
  }

  return { nameSpace, name, version: version || '1.0.0' };
}

/**
 * Archive bucket name for a cutoff: the UTC year-month of the CUTOFF.
 *
 * Derived from the cutoff rather than the wall clock so a rerun of the same
 * retention window lands in the same bucket (B4).
 *
 * NOTE ON WHAT A BUCKET CONTAINS (cross-ticket, review round 1).
 * The bucket is named after the CUTOFF, not after the createTime of the rows in
 * it. A 30-day window therefore puts a WHOLE MONTH of runs into `2026-10` on the
 * first run, and a backfill with a wide window puts everything older than the
 * cutoff into that single bucket. So a bucket holds data at least as old as its
 * name, and possibly much older.
 *
 * That direction is the safe one for the purge workflow (#166): it only deletes
 * buckets whose name is older than its purge window, so it will always be
 * conservative — it can hold a bucket longer than the name suggests, but it will
 * never delete one too early because of this. Operators should read "2026-10" as
 * "archived no later than 2026-10", not "only October runs".
 */
export function bucketNameForCutoff(cutoff: Date): string {
  const year = cutoff.getUTCFullYear();
  const month = String(cutoff.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/** Default archive root for a data root. */
export function resolveArchiveRoot(dataRoot: string): string {
  return path.join(dataRoot, 'workflows', 'archive');
}

/** Default live catalog root for a data root. */
export function resolveCatalogRoot(dataRoot: string): string {
  return path.join(dataRoot, 'workflows', 'catalog');
}

/** `<catalogRoot>/<ns>/<name>/<version>` — the live definition directory. */
export function resolveDefinitionResourceDir(
  catalogRoot: string,
  definitionId: string,
): string {
  const { nameSpace, name, version } = parseWorkflowDefinitionId(definitionId);
  return path.join(
    catalogRoot,
    sanitisePathSegment(nameSpace),
    sanitisePathSegment(name),
    sanitisePathSegment(version),
  );
}

/**
 * `<catalogRoot>/<ns>/<name>/<version>/logs/<instanceId>.log`
 *
 * Pure path computation — unlike constructing an `InstanceResourceManager`,
 * this neither creates the directory nor opens a log transport. Resolving the
 * URL of a run that never wrote a log must not leave an empty `logs/` folder
 * behind on disk.
 */
export function resolveLiveLogPath(
  catalogRoot: string,
  definitionId: string,
  instanceId: string,
): string {
  return path.join(
    resolveDefinitionResourceDir(catalogRoot, definitionId),
    'logs',
    `${sanitisePathSegment(instanceId)}.log`,
  );
}

/** `<archiveRoot>/<ns>/<name>/<version>/<bucket>` — one archive bucket. */
export function resolveBucketDir(
  archiveRoot: string,
  definitionId: string,
  bucket: string,
): string {
  const { nameSpace, name, version } = parseWorkflowDefinitionId(definitionId);
  return path.join(
    archiveRoot,
    sanitisePathSegment(nameSpace),
    sanitisePathSegment(name),
    sanitisePathSegment(version),
    sanitisePathSegment(bucket),
  );
}

/**
 * Directory holding the live, rotated log segments of one workflow definition.
 *
 * `InstanceResourceManager` writes segment 0 to `logs/<instanceId>.log` and
 * winston rotates later segments to `logs/<instanceId>1.log`,
 * `logs/<instanceId>2.log`, ... (`maxsize: 10MB, maxFiles: 5`), keeping segment
 * 0 under the plain name.
 */
export function resolveDefinitionLogDir(catalogRoot: string, definitionId: string): string {
  return path.join(resolveDefinitionResourceDir(catalogRoot, definitionId), 'logs');
}

/** Directory holding the gzipped logs of one archive bucket. */
export function resolveBucketLogDir(bucketDir: string): string {
  return path.join(bucketDir, 'logs');
}

/**
 * Filename of one archived log SEGMENT inside a bucket.
 *
 * Segment 0 keeps `<instanceId>.log.gz`; rotated segments are
 * `<instanceId>.1.log.gz`, `<instanceId>.2.log.gz`, ... Mirroring winston's
 * numbering means a restore can put them back under the names the live tree
 * used, and a reader can tell the segments apart.
 *
 * @param segment 0-based rotation index (0 = `<instanceId>.log`).
 */
export function resolveArchivedLogSegmentPath(
  bucketDir: string,
  instanceId: string,
  segment = 0,
): string {
  const base = sanitisePathSegment(instanceId);
  const name = segment > 0 ? `${base}.${segment}.log.gz` : `${base}.log.gz`;
  return path.join(resolveBucketLogDir(bucketDir), name);
}

/** Path of the FIRST (and usually only) gzipped log for an archived instance. */
export function resolveArchivedLogPath(bucketDir: string, instanceId: string): string {
  return resolveArchivedLogSegmentPath(bucketDir, instanceId, 0);
}

/**
 * Part filename for a 1-based part index.
 *
 * Part 1 keeps the documented `instances.ndjson.gz`; later parts are
 * `instances.002.ndjson.gz`, `instances.003.ndjson.gz`, ... so an existing part
 * is never rewritten (B4).
 */
export function partFileName(index: number): string {
  if (index <= 1) return 'instances.ndjson.gz';
  return `instances.${String(index).padStart(3, '0')}.ndjson.gz`;
}

/** Bucket manifest filename. */
export const BUCKET_MANIFEST_FILENAME = 'manifest.json';

/**
 * Marker an in-progress archive run holds while it appends to a bucket.
 *
 * This is a CROSS-TICKET contract, not an internal detail: the purge workflow
 * (Ticket C) skips any bucket that contains `.lock` or `.archive.lock`, using
 * exactly this name. Writing it is what makes that skip fire; a purge that runs
 * mid-append would otherwise delete the bucket this run is still writing to and
 * whose rows it is about to remove from MongoDB.
 */
export const ARCHIVE_LOCK_FILENAME = '.archive.lock';

/** Run-level lock file, held at the archive root for a whole run. */
export const ARCHIVE_RUN_LOCK_FILENAME = '.archive.lock';

/** `<archiveRoot>/.archive.lock` — one holder at a time, across processes. */
export function resolveRunLockPath(archiveRoot: string): string {
  return path.join(archiveRoot, ARCHIVE_RUN_LOCK_FILENAME);
}

/** `<bucketDir>/.archive.lock` — the marker Ticket C's purge looks for. */
export function resolveBucketLockPath(bucketDir: string): string {
  return path.join(bucketDir, ARCHIVE_LOCK_FILENAME);
}

/** Root archive index filename. */
export const ARCHIVE_INDEX_FILENAME = 'manifest.index.json';
