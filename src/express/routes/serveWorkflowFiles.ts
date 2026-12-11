/**
 * The `workflows` folder of the data root, under `/cdn`.
 *
 * The CDN is an `express.static` over APP_DATA_ROOT, and the workflow engine
 * keeps its working files in `<data root>/workflows`: schedule files, catalog
 * definitions, run logs, browser-automation artifacts, the termination outbox
 * and the instance archive. None of that is static content. This guard keeps
 * the folder off the static handler and serves only two kinds of file from it,
 * each to a signed-in caller who may see the run the file belongs to:
 *
 * - a live run log, `catalog/<nameSpace>/<name>/<version>/logs/<instanceId>.log`,
 *   which is the URL `workflowInstanceLogFileUrl` hands to the log viewers;
 * - a browser-automation artifact,
 *   `artifacts/playwright/<instanceId>/<sessionId>/<file>`, which the
 *   browser-automation steps return as a URL in their output.
 *
 * Everything else in the folder is refused with 404, whoever asks. The archive
 * subtree has its own handler (`serveArchivedWorkflowLog`), mounted before this
 * one, which applies the same run check to archived logs.
 *
 * "May see the run" is the workflow service's run rule
 * (`getWorkflowInstanceLogAccess`, see `services/Workflow/runAccess.ts`): the
 * user who started it, and workflow administrators and operators of its client.
 * The run must be in the live collection: a file whose run cannot be found has
 * no client to check against, so it is not served from here. (The service would
 * let any administrator or operator have it; that rule stays for archived logs,
 * whose runs have left the collection.) A live log must also be the one at the
 * run's own location. A refusal is a 404, the same as a missing file, so a
 * caller cannot tell which runs exist.
 *
 * Like the archive guard, every decision is made on the resolved file system
 * path (decode once, resolve against the static root, realpath the longest
 * existing prefix, compare case-folded as well), never on the URL string, so
 * percent-encoded, double-slash, dot-segment and case-variant spellings land on
 * the same decision as the plain one.
 */

import * as fs from 'fs';
import * as path from 'path';

import logger from '@reactory/server-core/logging';
import { resolveLiveLogPath } from '@reactory/server-modules/reactory-core/workflow/ArchiveManager/archivePaths';

import { realpathLongestExisting, resolveStaticRoot } from './serveArchivedWorkflowLog';
import { isAuthenticatedUser, runFileAccess } from './workflowRunFileAccess';

export type WorkflowFileDecisionKind =
  /** Not inside a `workflows` folder: not this guard's business. */
  | 'not-workflows'
  /** A malformed escape or a NUL byte. */
  | 'bad-path'
  /** A live run log. */
  | 'live-log'
  /** A browser-automation artifact of a run. */
  | 'artifact'
  /** Anything else inside the folder: never served. */
  | 'denied';

export interface IWorkflowFileDecision {
  kind: WorkflowFileDecisionKind;
  /** Absolute, realpath-resolved path of the file the request would open. */
  file?: string;
  /** Canonical `workflows` folder the file is in. */
  root?: string;
  /** The run the file belongs to (live logs and artifacts). */
  instanceId?: string;
}

const LIVE_LOG_SUFFIX = '.log';

/**
 * The `workflows` folders the CDN could reach: the one under the static root
 * (APP_DATA_ROOT), and the one under REACTORY_DATA, which the engine writes
 * catalog files, logs and the archive to. In shipped configurations they are
 * the same folder.
 */
export function resolveWorkflowRootsForCdn(): string[] {
  const roots = [process.env.APP_DATA_ROOT, process.env.REACTORY_DATA]
    .filter((root): root is string => typeof root === 'string' && root.trim().length > 0)
    .map((root) => path.resolve(root, 'workflows'));
  return Array.from(new Set(roots));
}

const rootCache = new Map<string, string>();

/** Test hook: forget the canonical roots. */
export function clearWorkflowFilesPathCache(): void {
  rootCache.clear();
}

function canonicalRoot(root: string): string {
  const cached = rootCache.get(root);
  if (cached) return cached;
  const real = realpathLongestExisting(root);
  rootCache.set(root, real);
  return real;
}

/**
 * The path segments of `target` below `root`, or null when it is not inside
 * it. Compared exactly, then case-folded: a case-insensitive volume serves
 * `/Workflows/...` from the same folder, and `realpath` keeps the casing it
 * was asked for there. Over-matching is harmless, as on a case-sensitive
 * volume the case-variant path does not exist.
 */
function segmentsInside(target: string, root: string): string[] | null {
  const inside = (candidate: string, base: string) => candidate === base || candidate.startsWith(`${base}${path.sep}`);
  let relative: string | null = null;
  if (inside(target, root)) relative = path.relative(root, target);
  else if (inside(target.toLowerCase(), root.toLowerCase())) relative = path.relative(root.toLowerCase(), target.toLowerCase());
  if (relative === null) return null;
  return relative.split(path.sep).filter((segment) => segment.length > 0);
}

/** What a run file is, from its segments below the `workflows` folder. */
function classify(segments: string[]): Pick<IWorkflowFileDecision, 'kind' | 'instanceId'> {
  const lower = segments.map((segment) => segment.toLowerCase());

  // catalog/<ns>/<name>/<version>/logs/<instanceId>.log
  if (lower.length === 6 && lower[0] === 'catalog' && lower[4] === 'logs'
    && lower[5].endsWith(LIVE_LOG_SUFFIX) && lower[5].length > LIVE_LOG_SUFFIX.length) {
    return { kind: 'live-log', instanceId: segments[5].slice(0, -LIVE_LOG_SUFFIX.length) };
  }

  // artifacts/playwright/<instanceId>/<sessionId>/<file...>
  if (lower.length >= 5 && lower[0] === 'artifacts' && lower[1] === 'playwright') {
    return { kind: 'artifact', instanceId: segments[2] };
  }

  return { kind: 'denied' };
}

/**
 * Decide what a CDN request inside a `workflows` folder is, from the file it
 * would open.
 */
export function resolveWorkflowFileDecision(
  rawPath: string,
  options: { staticRoot?: string; workflowRoots?: string[] } = {},
): IWorkflowFileDecision {
  const staticRoot = options.staticRoot || resolveStaticRoot();
  const roots = options.workflowRoots ?? resolveWorkflowRootsForCdn();
  if (!staticRoot || roots.length === 0) return { kind: 'not-workflows' };

  let decoded: string;
  try {
    decoded = decodeURIComponent(String(rawPath ?? ''));
  } catch {
    return { kind: 'bad-path' };
  }
  if (decoded.includes('\0')) return { kind: 'bad-path' };

  const candidate = path.resolve(staticRoot, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  const file = realpathLongestExisting(candidate);

  for (const root of roots) {
    const rootReal = canonicalRoot(root);
    const segments = segmentsInside(file, rootReal);
    if (segments === null) continue;
    return { ...classify(segments), file, root: rootReal };
  }
  return { kind: 'not-workflows' };
}

/** True when `rawPath` resolves to a run file this guard may serve (used by the rate limiter). */
export function isWorkflowRunFileRequest(rawPath: string): boolean {
  const { kind } = resolveWorkflowFileDecision(rawPath);
  return kind === 'live-log' || kind === 'artifact';
}

/** Whether two canonical paths name the same file (case-folded, as above). */
const samePath = (a: string, b: string): boolean => a === b || a.toLowerCase() === b.toLowerCase();

/**
 * Whether the file is the run's live log: the one `workflowInstanceLogFileUrl`
 * points at. Rotated segments and copies elsewhere are not.
 */
function isTheRunsLiveLog(decision: IWorkflowFileDecision, definitionId: string): boolean {
  const expected = realpathLongestExisting(
    resolveLiveLogPath(path.join(decision.root as string, 'catalog'), definitionId, decision.instanceId as string),
  );
  return samePath(expected, decision.file as string);
}

const notFound = (res: any): void => {
  res.status(404).send('Not found');
};

/**
 * Express middleware: the `workflows` folder boundary. Mounted after the
 * archive handler and before `express.static`; it answers every request inside
 * the folder itself and calls `next()` for everything else.
 */
export async function serveWorkflowFiles(
  req: { path: string; user?: any; context?: any; partner?: any },
  res: any,
  next: (error?: any) => void,
): Promise<void> {
  try {
    await guardWorkflowFile(req, res, next);
  } catch (error) {
    next(error);
  }
}

async function guardWorkflowFile(
  req: { path: string; user?: any; context?: any; partner?: any },
  res: any,
  next: (error?: any) => void,
): Promise<void> {
  const decision = resolveWorkflowFileDecision(req.path);

  if (decision.kind === 'not-workflows') {
    next();
    return;
  }
  if (decision.kind === 'bad-path') {
    res.status(400).send('Invalid path');
    return;
  }
  if (decision.kind === 'denied') {
    logger.warn('Refused a CDN request for a workflow engine file', { path: req.path });
    notFound(res);
    return;
  }

  if (!isAuthenticatedUser(req.user)) {
    res.status(401).send('Authentication required');
    return;
  }

  const access = await runFileAccess(req, decision.instanceId as string);
  // `definitionId` is set only when the run was found in the live collection.
  const permitted = access.permitted && !!access.definitionId
    && (decision.kind !== 'live-log' || isTheRunsLiveLog(decision, access.definitionId));
  if (!permitted) {
    logger.warn('Refused a workflow run file the caller may not see', { path: req.path, kind: decision.kind });
    notFound(res);
    return;
  }

  const file = decision.file as string;
  fs.stat(file, (statError, stat) => {
    if (statError || !stat.isFile()) {
      notFound(res);
      return;
    }
    const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' };
    if (decision.kind === 'live-log') {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
    } else {
      // Artifacts are page captures and step records: never let one run as a
      // document of this origin.
      headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    }
    res.sendFile(file, { headers, dotfiles: 'ignore' }, (sendError: any) => {
      if (!sendError) return;
      if (res.headersSent) return;
      if (sendError.code === 'ENOENT' || sendError.status === 404) {
        notFound(res);
        return;
      }
      logger.error('Failed to send a workflow run file', { path: file, error: sendError });
      res.status(500).send('Failed to read file');
    });
  });
}

/**
 * Express middleware: second barrier, immediately before `express.static`.
 * Nothing inside a `workflows` folder is ever a static asset, whatever the
 * guard above concluded.
 */
export function denyWorkflowsStatic(
  req: { path: string },
  res: any,
  next: (error?: any) => void,
): void {
  const decision = resolveWorkflowFileDecision(req.path);
  if (decision.kind === 'not-workflows') {
    next();
    return;
  }
  if (decision.kind === 'bad-path') {
    res.status(400).send('Invalid path');
    return;
  }
  logger.warn('Refused a static request for a workflow engine file', { path: req.path, kind: decision.kind });
  notFound(res);
}

export default serveWorkflowFiles;
