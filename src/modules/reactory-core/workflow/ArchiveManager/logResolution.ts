/**
 * Where a workflow run's log actually lives.
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * `WorkflowResolver.workflowInstanceLogFileUrl` used to answer this inline, and
 * it cannot be unit-tested in a worktree that lacks the resolver's transitive
 * imports (`reactory-telemetry`, generated client configs). Extracting the
 * DECISION leaves only URL assembly in the resolver, and makes the three
 * branches — live, archived, absent — directly testable here.
 *
 * THE RULE (B8 of the archive ticket)
 * -----------------------------------
 * Once a run is archived its live log is gone, so a resolver that only looks at
 * the live path reports "no log" for runs that have one. Callers cannot tell
 * "archived" from "never existed", and the ticket explicitly forbids collapsing
 * the two into a silent null. So an archived run resolves to its archived
 * `.log.gz`, and `missing` means "no log anywhere".
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  resolveArchiveRoot,
  resolveCatalogRoot,
  resolveLiveLogPath,
} from './archivePaths';
import { findArchivedLogFile, findArchivedLogFileAnywhere } from './archiveIo';

export type InstanceLogTargetStatus = 'live' | 'archived' | 'missing';

export interface IInstanceLogTarget {
  status: InstanceLogTargetStatus;
  /** Absolute path of the log, or null when `status` is `missing`. */
  path: string | null;
  /**
   * Which bucket the log was found in, when `status` is `archived`.
   * Kept for callers that want to surface "this is an archived run" in the UI.
   */
  bucket?: string;
}

export interface IResolveInstanceLogTargetOptions {
  /** REACTORY_DATA / APP_DATA_ROOT equivalent. */
  dataRoot: string;
  instanceId: string;
  /**
   * The run's `workflowDefinitionId`, when its row still exists. Omitted for a
   * run that has already been archived out of the collection — then the log is
   * looked up across the archive instead.
   */
  definitionId?: string | null;
  archiveRoot?: string;
  catalogRoot?: string;
}

/**
 * Resolve a run's log to a live file, an archived file, or nothing.
 *
 * Never throws: a missing log is a normal state (there are fewer logs than
 * instances), so a filesystem error degrades to `missing` rather than breaking
 * the query that asked for the URL.
 */
export async function resolveInstanceLogTarget(
  options: IResolveInstanceLogTargetOptions,
): Promise<IInstanceLogTarget> {
  return resolveTarget(options);
}

/**
 * The CDN-relative path for a log file, or null when it cannot be served.
 *
 * N3: the resolver's URL assembly (`path.relative` + `/cdn/` prefix) had no
 * executing test because `WorkflowResolver` cannot load in a worktree without
 * the telemetry module and generated client configs. Extracting the ONE thing
 * that can silently go wrong — a relative path that starts with `..` because the
 * archive root sits outside REACTORY_DATA, which express.static would never
 * serve — makes it testable here, and the resolver is left with string concat.
 *
 * Returns a POSIX path (URLs are not platform paths) WITHOUT a leading slash;
 * the caller joins it onto the CDN root. `null` means "not servable".
 */
export function toCdnRelativePath(dataRoot: string, absolutePath: string): string | null {
  if (!dataRoot || !absolutePath) return null;

  const root = path.resolve(dataRoot);
  const target = path.resolve(absolutePath);
  const relative = path.relative(root, target);

  if (!relative || relative === '') return null;
  // `..` at the head means the file lives outside the served root.
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }

  return relative.split(path.sep).join('/');
}

/**
 * The bucket directory name (`YYYY-MM`) of an archived log, so a caller can say
 * "this run is archived in 2026-10" rather than guessing from the `.log.gz`
 * suffix (N2).
 */
function bucketOf(archivedLogPath: string): string {
  // .../<ns>/<name>/<version>/<bucket>/logs/<id>.log.gz
  const parts = archivedLogPath.split(path.sep).filter(Boolean);
  const logsIndex = parts.lastIndexOf('logs');
  return logsIndex > 0 ? parts[logsIndex - 1] : '';
}

async function resolveTarget(
  options: IResolveInstanceLogTargetOptions,
): Promise<IInstanceLogTarget> {
  const { dataRoot, instanceId, definitionId } = options;
  const archiveRoot = options.archiveRoot || resolveArchiveRoot(dataRoot);
  const catalogRoot = options.catalogRoot || resolveCatalogRoot(dataRoot);

  if (!instanceId) return { status: 'missing', path: null };

  // 1. Live path. Computed without constructing an InstanceResourceManager,
  //    whose constructor mkdirs `logs/` and opens a log transport — a read path
  //    must not create directories as a side effect.
  if (definitionId) {
    const livePath = resolveLiveLogPath(catalogRoot, definitionId, instanceId);
    if (fs.existsSync(livePath)) {
      return { status: 'live', path: livePath };
    }
  }

  // 2. Archived path, scoped to the definition when we know it.
  if (definitionId) {
    const scoped = await findArchivedLogFile({ archiveRoot, definitionId, instanceId });
    if (scoped) return { status: 'archived', path: scoped, bucket: bucketOf(scoped) };
  }

  // 3. Archived path, across every bucket. This is the case for a run whose
  //    row has already been deleted from the live collection, so its definition
  //    id is no longer available.
  const anywhere = await findArchivedLogFileAnywhere({ archiveRoot, instanceId });
  if (anywhere) return { status: 'archived', path: anywhere, bucket: bucketOf(anywhere) };

  return { status: 'missing', path: null };
}
