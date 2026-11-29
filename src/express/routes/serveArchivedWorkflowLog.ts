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
 * Three things close that:
 *  1. `denyArchivedStatic` runs BEFORE `express.static` and 404s the entire
 *     archive subtree, so no file in it is ever served as a static asset.
 *  2. `serveArchivedWorkflowLog` is the only way in, and it requires a REAL
 *     authenticated user — `passport.authenticate(['jwt','anonymous'])` never
 *     rejects, because the anonymous strategy always succeeds, so being "past
 *     passport" proves nothing.
 *  3. The instance payloads (`instances*.ndjson.gz`, `manifest.json`) have NO
 *     web route at all. They are export artefacts for restore/audit, not
 *     downloadables.
 *
 * PATH SAFETY
 * -----------
 * The requested path is attacker-influenced, so it is never handed to the
 * filesystem as-is. Each segment must match an allowlist that cannot express
 * traversal, and the assembled path is then checked to stay under the data root.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

import logger from '@reactory/server-core/logging';

/** Every archived artefact lives under this prefix. */
export const ARCHIVE_ROOT_PREFIX = '/workflows/archive';

/** App-data-relative paths the decoder owns. */
const ARCHIVED_LOG_PATH = /^\/workflows\/archive\/.+\.log\.gz$/;

/**
 * One URL path segment we are willing to resolve.
 *
 * Must start with an alphanumeric, underscore or hyphen — so it can never be `.`
 * or `..` — and may then contain dots (version strings, bucket months and log
 * filenames all need them).
 */
const SAFE_PATH_SEGMENT = /^(?!\.+$)[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** True for anything inside the archive subtree. */
export function isArchivePath(requestPath: string): boolean {
  const value = String(requestPath ?? '');
  return value === ARCHIVE_ROOT_PREFIX || value.startsWith(`${ARCHIVE_ROOT_PREFIX}/`);
}

/**
 * True when `requestPath` is an archived workflow LOG this handler serves.
 * Exported so the route can be reasoned about (and tested) without Express.
 */
export function isArchivedWorkflowLogPath(requestPath: string): boolean {
  return ARCHIVED_LOG_PATH.test(requestPath);
}

/**
 * True for archive artefacts that must NEVER be served over HTTP.
 *
 * That is everything in the subtree that is not a decoded log: the NDJSON
 * payload, the bucket manifest, the root index, and anything else a future
 * version might write. Expressed as "archive path AND not a log" so a new
 * artefact is denied by default rather than leaking by omission.
 */
export function isArchivedPayloadPath(requestPath: string): boolean {
  return isArchivePath(requestPath) && !isArchivedWorkflowLogPath(requestPath);
}

/**
 * True when the request carries a REAL identity.
 *
 * The anonymous strategy always succeeds with `{ id: -1, anon: true }`, so the
 * presence of `req.user` is not evidence of authentication. Both markers are
 * checked: a caller that lost the `anon` flag but kept id -1 is still anonymous.
 */
export function isAuthenticatedUser(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  // ReactoryAnonStrategy's guest. `JwtAuth` also short-circuits userId '-1'.
  if (user.anon === true) return false;

  // A real user always carries an id (User.id is a String; the JWT strategy
  // returns the User document). Absence of one is not an identity.
  const id = user.id;
  if (id === undefined || id === null || id === '') return false;
  if (id === -1 || id === '-1') return false;

  return true;
}

/**
 * Resolve `requestPath` to an absolute file inside `dataRoot`.
 *
 * Returns null for anything we will not serve: a missing data root, an empty
 * path, a segment outside the allowlist, or a result that escapes the root. The
 * caller turns null into a 400 and never touches the filesystem.
 */
export function resolveArchivedLogFile(dataRoot: string, requestPath: string): string | null {
  if (!dataRoot || !requestPath) return null;

  const segments = String(requestPath).split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  // Every segment must be an allowlisted name. This is what makes `..`
  // (and absolute paths, and backslash tricks) impossible to express.
  for (const segment of segments) {
    if (!SAFE_PATH_SEGMENT.test(segment)) return null;
  }

  const root = path.resolve(dataRoot);
  const target = path.join(root, ...segments);

  // Belt and braces: even with validated segments, never serve outside the root.
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) return null;
  return target;
}

/**
 * Express middleware: hard-404 the whole archive subtree.
 *
 * Mounted BEFORE `express.static`, so no archived file is ever served as a static
 * asset. 404 rather than 403 so the response does not confirm that a bucket or
 * instance id exists.
 */
export function denyArchivedStatic(
  req: { path: string },
  res: any,
  next: (error?: any) => void,
): void {
  if (!isArchivePath(req.path)) {
    next();
    return;
  }

  logger.warn('Refused a static request for an archived workflow artefact', { path: req.path });
  res.status(404).send('Not found');
}

/**
 * Express middleware: decode an archived log for an authenticated caller and send
 * it as `text/plain`; 401 without a real identity; `next()` for anything that is
 * not an archived log (so the deny middleware can handle the rest).
 */
export function serveArchivedWorkflowLog(
  req: { path: string; user?: any },
  res: any,
  next: (error?: any) => void,
): void {
  if (!isArchivedWorkflowLogPath(req.path)) {
    next();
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

  const dataRoot = process.env.APP_DATA_ROOT || process.env.REACTORY_DATA || '';
  const file = resolveArchivedLogFile(dataRoot, req.path);

  if (!file) {
    logger.warn('Refused an archived workflow log path outside the data root', { path: req.path });
    res.status(400).send('Invalid archived log path');
    return;
  }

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

export default serveArchivedWorkflowLog;
