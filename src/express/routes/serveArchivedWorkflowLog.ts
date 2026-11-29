/**
 * Serve archived workflow logs as TEXT.
 *
 * WHY THIS EXISTS (F3)
 * --------------------
 * `WorkflowArchiveService` stores a run's log gzipped
 * (`<REACTORY_DATA>/workflows/archive/<ns>/<name>/<version>/<bucket>/logs/<id>.log.gz`),
 * and `workflowInstanceLogFileUrl` now returns a `/cdn/...` URL for that file when
 * the live log is gone. But the CDN is a plain `express.static` over
 * APP_DATA_ROOT, and `send` maps `.gz` to `application/gzip` and strips
 * `Content-Encoding` — so the browser gets compressed bytes and the two real
 * consumers (the PWA's inspector and its `useWorkflowInstance` hook) both do
 * `fetch(url).then(r => r.text())`, rendering mojibake.
 *
 * The honest fix is to decode on the way out: the URL contract stays "this is the
 * run's log", and every consumer sees plain text without knowing about gzip.
 * A 404/500 is returned for a missing or unreadable file, never mojibake.
 *
 * Scope: ONLY `/workflows/archive/**\/*.log.gz`. Nothing else under the CDN
 * changes, and the path is resolved under APP_DATA_ROOT with an escape check.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

import logger from '@reactory/server-core/logging';

/** App-data-relative paths this handler owns. */
const ARCHIVED_LOG_PATH = /^\/workflows\/archive\/.+\.log\.gz$/;

/**
 * True when `requestPath` is an archived workflow log this handler serves.
 * Exported so the route can be reasoned about (and tested) without Express.
 */
export function isArchivedWorkflowLogPath(requestPath: string): boolean {
  return ARCHIVED_LOG_PATH.test(requestPath);
}

/**
 * Resolve `requestPath` to an absolute file inside `dataRoot`, or null when the
 * path would escape it.
 */
export function resolveArchivedLogFile(dataRoot: string, requestPath: string): string | null {
  if (!dataRoot) return null;

  const root = path.resolve(dataRoot);
  const target = path.resolve(root, `.${path.posix.normalize(requestPath)}`);

  if (target !== root && !target.startsWith(`${root}${path.sep}`)) return null;
  return target;
}

/**
 * Express middleware. Decodes an archived log and sends it as `text/plain`;
 * calls `next()` for anything else.
 *
 * Deliberately synchronous file reads: a workflow log is small (10 MB rotation
 * ceiling in `InstanceResourceManager`), and this only ever runs on the CDN path.
 */
export function serveArchivedWorkflowLog(
  req: { path: string },
  res: any,
  next: (error?: any) => void,
): void {
  if (!isArchivedWorkflowLogPath(req.path)) {
    next();
    return;
  }

  const dataRoot = process.env.APP_DATA_ROOT || process.env.REACTORY_DATA || '';
  const file = resolveArchivedLogFile(dataRoot, req.path);

  if (!file) {
    logger.warn('Refused an archived workflow log path outside the data root', { path: req.path });
    res.status(400).send('Invalid archived log path');
    return;
  }

  if (!fs.existsSync(file)) {
    // Archived runs are resolved through the bucket manifest, so a missing file
    // here means the payload was pruned after the URL was minted.
    res.status(404).send('Archived log not found');
    return;
  }

  fs.readFile(file, (readError: NodeJS.ErrnoException | null, compressed: Buffer) => {
    if (readError) {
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
