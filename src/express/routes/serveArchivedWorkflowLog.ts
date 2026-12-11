/**
 * Serve archived workflow logs as TEXT — and refuse everything else in the
 * archive subtree.
 *
 * WHY THE DECODER EXISTS (F3)
 * ---------------------------
 * `WorkflowArchiveService` stores a run's log gzipped
 * (`<REACTORY_DATA>/workflows/archive/<ns>/<name>/<version>/<bucket>/logs/<id>.log.gz`),
 * and `workflowInstanceLogFileUrl` returns a `/cdn/...` URL for that file when the
 * live log is gone. But the CDN is a plain `express.static` over APP_DATA_ROOT, and
 * `send` maps `.gz` to `application/gzip` and strips `Content-Encoding` — so the
 * browser gets compressed bytes and the consumer (`fetch(url).then(r => r.text())`)
 * renders mojibake. Decoding on the way out keeps the URL contract intact.
 *
 * WHY THE DENY EXISTS (security review, B1)
 * -----------------------------------------
 * The archive lives under `<REACTORY_DATA>/workflows/archive/`, and in the shipped
 * configs `APP_DATA_ROOT` and `REACTORY_DATA` are the same directory — so
 * `express.static(APP_DATA_ROOT)` published every bucket to the internet. The
 * paths are guessable (namespace, workflow name and version come from the
 * registry; the bucket is a month; the filenames are fixed), so
 * `instances.ndjson.gz` — which holds COMPLETE instance documents including
 * inputs, variables and step results, sometimes with credentials — was fetchable
 * by anyone.
 *
 * DECIDE ON THE FILE, NOT THE URL (review round 2)
 * ------------------------------------------------
 * A first attempt matched `req.path` against `/workflows/archive`. That is not the
 * string `express.static` acts on: serve-static percent-decodes, joins and
 * normalises the path before opening anything, so `/workflows/%61rchive/...`,
 * `/workflows//archive/...`, `/workflows/./archive/...` and (on a case-insensitive
 * volume) `/Workflows/Archive/...` all reached the disk while the raw-string check
 * saw none of them. Every one of those leaked the payload.
 *
 * So the decision is made on the resolved filesystem path instead:
 *   1. decode exactly once (`decodeURIComponent`; a malformed escape is a 400),
 *   2. `path.resolve` against the static root — this collapses `//`, `.` and `..`,
 *   3. `realpath` the longest existing prefix, which resolves symlinks AND
 *      canonicalises case on a case-insensitive filesystem,
 *   4. compare against the realpath of the archive root.
 * Whatever the URL looked like, a request is only "not archive" if the FILE it
 * would open is not inside the archive.
 *
 * Access rules once inside:
 *   - `<…>/logs/<id>.log.gz` → serve decoded, but ONLY to a real authenticated
 *     user (the anonymous strategy always succeeds, so being past passport proves
 *     nothing) who may see run `<id>` (`workflowRunFileAccess.ts`); anyone else
 *     gets the 404 a missing log gets;
 *   - anything else in the subtree (the NDJSON payload, the manifests, any future
 *     artefact) → 404, even for an authenticated caller. They are restore/audit
 *     export artefacts, not downloads.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

import logger from '@reactory/server-core/logging';

import { isAuthenticatedUser, runFileAccess } from './workflowRunFileAccess';

/** Every archived artefact lives under this prefix (for cheap pre-checks/tests). */
export const ARCHIVE_ROOT_PREFIX = '/workflows/archive';

/** The only file shape this route will ever send. */
const ARCHIVED_LOG_SUFFIX = '.log.gz';
const LOGS_DIR = 'logs';

export type ArchiveDecisionKind = 'not-archive' | 'payload' | 'log' | 'bad-path';

export interface IArchiveDecision {
  kind: ArchiveDecisionKind;
  /** Absolute, realpath-resolved path of the file the request would open. */
  file?: string;
  /** Absolute realpath of the archive root, for diagnostics. */
  archiveRoot?: string;
}

/** True for anything that LOOKS like the archive prefix before decoding. */
export function isArchivePath(requestPath: string): boolean {
  const value = String(requestPath ?? '');
  return value === ARCHIVE_ROOT_PREFIX || value.startsWith(`${ARCHIVE_ROOT_PREFIX}/`);
}

/** True when `requestPath` is spelled as an archived log (raw, undecoded). */
export function isArchivedWorkflowLogPath(requestPath: string): boolean {
  const value = String(requestPath ?? '');
  return isArchivePath(value) && value.endsWith(ARCHIVED_LOG_SUFFIX);
}

/**
 * True for archive artefacts that must NEVER be served over HTTP.
 *
 * Expressed as "inside the archive AND not a log" so a new artefact type is
 * denied by default rather than leaking by omission.
 */
export function isArchivedPayloadPath(requestPath: string): boolean {
  return isArchivePath(requestPath) && !isArchivedWorkflowLogPath(requestPath);
}

// `isAuthenticatedUser` moved to `workflowRunFileAccess.ts`, which both workflow
// file handlers share; re-exported here for existing importers.
export { isAuthenticatedUser };

/**
 * `realpath` the longest existing prefix of `target`, then re-append the rest.
 *
 * Lets us canonicalise a path that does not exist yet (a 404 candidate) the same
 * way we canonicalise the archive root, and resolves symlinks + case folding for
 * the part that does exist.
 */
export function realpathLongestExisting(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];

  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        // Nothing on this path exists; the lexical form is all we have.
        return path.resolve(target);
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Cache of the canonical archive root per data root (it does not move). */
const archiveRootCache = new Map<string, string>();

/** Test hook: forget the cached archive roots. */
export function clearArchivePathCache(): void {
  archiveRootCache.clear();
}

/** Static root the CDN serves. */
export function resolveStaticRoot(): string {
  return process.env.APP_DATA_ROOT || process.env.REACTORY_DATA || '';
}

/** Archive root as written by WorkflowArchiveService. */
export function resolveArchiveRootForCdn(): string {
  const dataRoot = process.env.REACTORY_DATA || process.env.APP_DATA_ROOT || '';
  if (!dataRoot) return '';
  return path.join(dataRoot, 'workflows', 'archive');
}

/** Canonical archive root, memoised per data root. */
function archiveRootReal(archiveRoot: string): string {
  const cached = archiveRootCache.get(archiveRoot);
  if (cached) return cached;
  const real = realpathLongestExisting(archiveRoot);
  archiveRootCache.set(archiveRoot, real);
  return real;
}

/**
 * Decide what to do with a request, based on the FILE it would open.
 *
 * This is the single place the archive boundary is decided; the log route and the
 * static deny both consume it, so they cannot disagree.
 */
export function resolveArchiveDecision(
  rawPath: string,
  options: { staticRoot?: string; archiveRoot?: string } = {},
): IArchiveDecision {
  const staticRoot = options.staticRoot || resolveStaticRoot();
  const archiveRoot = options.archiveRoot || resolveArchiveRootForCdn();
  if (!staticRoot || !archiveRoot) return { kind: 'bad-path' };

  // 1. Decode once. A malformed escape is a bad request, not something to pass on.
  let decoded: string;
  try {
    decoded = decodeURIComponent(String(rawPath ?? ''));
  } catch {
    return { kind: 'bad-path' };
  }
  if (decoded.includes('\0')) return { kind: 'bad-path' };

  // 2. Resolve against the static root — collapses `//`, `.` and `..`.
  const candidate = path.resolve(staticRoot, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  const rootResolved = path.resolve(staticRoot);
  if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}${path.sep}`)) {
    // Outside the served root entirely: express.static cannot serve it either.
    return { kind: 'not-archive' };
  }

  // 3 & 4. Canonicalise and compare with the canonical archive root.
  const targetReal = realpathLongestExisting(candidate);
  const archiveReal = archiveRootReal(archiveRoot);

  // Case-insensitive volumes (macOS, Windows, some mounts) serve
  // `/Workflows/Archive/...` from the same file, and `realpath` does NOT
  // canonicalise the case of a component that already exists — it returns the
  // casing it was asked for on those platforms. So fall back to a case-folded
  // comparison. Over- denying is harmless: on a case-SENSITIVE filesystem a
  // case-variant path does not exist, so 404 is the correct answer either way.
  const exactInside =
    targetReal === archiveReal || targetReal.startsWith(`${archiveReal}${path.sep}`);
  const targetFold = targetReal.toLowerCase();
  const archiveFold = archiveReal.toLowerCase();
  const foldedInside =
    targetFold === archiveFold || targetFold.startsWith(`${archiveFold}${path.sep}`);

  if (!exactInside && !foldedInside) return { kind: 'not-archive' };

  // Relative path is computed from the case-folded pair when only that matched.
  const relative = exactInside
    ? path.relative(archiveReal, targetReal)
    : path.relative(archiveFold, targetFold);

  const segments = relative.split(path.sep).filter((segment: string) => segment.length > 0);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1].toLowerCase() : '';
  const parentSegment =
    segments.length >= 2 ? segments[segments.length - 2].toLowerCase() : '';

  const isLog =
    segments.length >= 3 &&
    parentSegment === LOGS_DIR &&
    lastSegment.endsWith(ARCHIVED_LOG_SUFFIX);

  return {
    kind: isLog ? 'log' : 'payload',
    file: targetReal,
    archiveRoot: archiveReal,
  };
}

/**
 * Express middleware: the archive boundary.
 *
 * Mounted BEFORE `express.static`, and it handles every outcome itself for
 * anything inside the archive — so static never sees an archived path at all.
 */
export function serveArchivedWorkflowLog(
  req: { path: string; user?: any; context?: any; partner?: any },
  res: any,
  next: (error?: any) => void,
): void {
  const decision = resolveArchiveDecision(req.path);

  if (decision.kind === 'bad-path') {
    logger.warn('Refused a malformed archived-artefact path', { path: req.path });
    res.status(400).send('Invalid archived log path');
    return;
  }

  if (decision.kind === 'not-archive') {
    next();
    return;
  }

  if (decision.kind === 'payload') {
    // The NDJSON and the manifests have no web route — not even for an admin.
    logger.warn('Refused a request for an archived workflow payload', { path: req.path });
    res.status(404).send('Not found');
    return;
  }

  // Past passport is not the same as authenticated: the anonymous strategy always
  // succeeds. Archived logs are run internals, so require a real user.
  if (!isAuthenticatedUser(req.user)) {
    logger.warn('Refused an archived workflow log for an unauthenticated caller', {
      path: req.path,
    });
    res.status(401).send('Authentication required');
    return;
  }

  const file = decision.file as string;

  // Only for a caller who may see the run (WP-04): its initiator, or a workflow
  // administrator or operator of its client. An archived run is usually gone
  // from the live collection, so in practice that means administrators and
  // operators, as for the URL `workflowInstanceLogFileUrl` mints. A refusal is
  // the same 404 as a missing file.
  runFileAccess(req, archivedLogInstanceId(file))
    .then((access) => {
      if (!access.permitted) {
        logger.warn('Refused an archived workflow log the caller may not see', { path: req.path });
        res.status(404).send('Archived log not found');
        return;
      }
      sendArchivedLog(file, res);
    })
    .catch((error) => next(error));
}

/**
 * The run an archived log belongs to: `<instanceId>.log.gz`, or a rotated
 * segment `<instanceId>.<n>.log.gz` (see `resolveArchivedLogSegmentPath`).
 */
export function archivedLogInstanceId(file: string): string {
  const name = path.basename(String(file ?? ''));
  const withoutSuffix = name.toLowerCase().endsWith(ARCHIVED_LOG_SUFFIX)
    ? name.slice(0, -ARCHIVED_LOG_SUFFIX.length)
    : name;
  return withoutSuffix.replace(/\.\d+$/, '');
}

/** Read, decode and send an archived log the caller may have. */
function sendArchivedLog(file: string, res: any): void {
  // A single read, with no preceding existsSync: a check-then-use pair on the
  // same path is a race, and the read already tells us whether the file is there.
  fs.readFile(file, (readError: NodeJS.ErrnoException | null, compressed: Buffer) => {
    if (readError) {
      if (readError.code === 'ENOENT') {
        // Archived runs are resolved through the bucket manifest, so a missing
        // file here means the payload was pruned after the URL was minted.
        res.status(404).send('Archived log not found');
        return;
      }
      logger.error('Failed to read an archived workflow log', { path: file, error: readError });
      res.status(500).send('Failed to read archived log');
      return;
    }

    zlib.gunzip(compressed, (gunzipError: Error | null, text: Buffer) => {
      if (gunzipError) {
        // A corrupt archive is a 500, not garbage in the client's log viewer.
        logger.error('Failed to decompress an archived workflow log', {
          path: file,
          error: gunzipError,
        });
        res.status(500).send('Archived log is not readable');
        return;
      }

      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      // The bytes are decompressed, so make sure no downstream layer claims they
      // are still gzipped.
      res.removeHeader('Content-Encoding');
      res.send(text);
    });
  });
}

/**
 * Express middleware: belt-and-braces second barrier, mounted immediately before
 * `express.static`.
 *
 * The main guard already intercepts everything inside the archive, so this should
 * never fire. It exists so that a future re-ordering, or a path the guard's
 * resolver somehow classifies as "not archive", still cannot publish a bucket.
 */
export function denyArchivedStatic(
  req: { path: string; user?: any },
  res: any,
  next: (error?: any) => void,
): void {
  const decision = resolveArchiveDecision(req.path);

  if (decision.kind === 'not-archive') {
    next();
    return;
  }

  if (decision.kind === 'bad-path') {
    res.status(400).send('Invalid archived log path');
    return;
  }

  logger.warn('Refused a static request for an archived workflow artefact', {
    path: req.path,
    kind: decision.kind,
  });
  res.status(404).send('Not found');
}

/** True when `rawPath` resolves to an archived log (used by the rate limiter). */
export function isArchivedLogRequest(rawPath: string): boolean {
  return resolveArchiveDecision(rawPath).kind === 'log';
}

export default serveArchivedWorkflowLog;
