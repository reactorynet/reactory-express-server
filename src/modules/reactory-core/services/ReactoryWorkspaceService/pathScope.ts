import fs from 'fs';
import path from 'path';
import { WorkspaceError } from './workspaceFile';

/**
 * Where a workspace path may point, and how that is proved.
 *
 * A workspace path is one the user could already reach: inside their own home
 * folder (the scope `<File scope="user" />` serves today) or inside the
 * workspace root (`REACTOR_WORKSPACE_ROOT/<userId>` on a hosted install). Every
 * path this feature touches — the `.code-workspace` file, a folder added to it —
 * is resolved through here first.
 *
 * The guard is the canonicalise-then-compare pattern already used by the agent
 * attachment macro (`reactory-reactor/ai/macro/support/macro.ts`): `..` is
 * refused before resolution (because `path.resolve` would silently collapse it),
 * both sides are realpathed, and the candidate must then sit inside a root. The
 * realpath is what defeats a symlink planted inside the allowed tree: the leaf
 * that resolves elsewhere is compared where it really is, not where it is spelled.
 */

/**
 * The longest existing prefix of `targetPath`, resolved through symlinks, with
 * the part that does not exist yet appended unchanged.
 *
 * The candidate usually does not exist — a workspace file is about to be
 * created, a folder may have been deleted — and `fs.realpath` throws on a
 * missing path, so the walk climbs until it finds something that exists.
 */
export function canonicaliseExistingPrefix(targetPath: string): string {
  const remaining: string[] = [];
  let current = path.resolve(targetPath);

  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return remaining.length === 0 ? real : path.join(real, ...remaining.reverse());
    } catch {
      const parent = path.dirname(current);
      // Reached the filesystem root without resolving anything: keep the
      // normalised path so the containment check can still refuse it.
      if (parent === current) return path.resolve(targetPath);
      remaining.push(path.basename(current));
      current = parent;
    }
  }
}

/** True when `candidate` is `parent` itself or sits underneath it. */
export function isInsideOrEqual(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * True when the path as spelled walks upwards (`..`).
 *
 * Checked on the raw string, before `path.resolve` collapses it, so an attempt
 * is reported as an attempt instead of quietly resolving into the root.
 */
export function hasTraversal(input: string): boolean {
  return input.split(/[\\/]+/).includes('..');
}

export interface IResolveScopedPathOptions {
  /** The directories the caller may reach. Each is canonicalised before comparing. */
  roots: string[];
  /** Where a relative path starts from. Defaults to the first root. */
  baseDir?: string;
}

/**
 * Resolve one caller-supplied path and confine it to the allowed roots.
 *
 * Returns the canonical path, which is the one every file operation should use:
 * on a host where the home folder goes through a symlink (`/var` ->
 * `/private/var`, a symlinked checkout) the canonical spelling is the only one
 * that compares equal to the canonical root.
 *
 * `INVALID_PATH` for a blank path, a null byte or a `..` segment;
 * `PATH_OUTSIDE_WORKSPACE` when the resolved path — after symlinks — is in none
 * of the roots.
 */
export function resolveScopedPath(input: string, options: IResolveScopedPathOptions): string {
  const candidate = typeof input === 'string' ? input.trim() : '';
  if (candidate.length === 0) {
    throw new WorkspaceError('INVALID_PATH', 'A path is required');
  }
  if (candidate.includes('\0')) {
    throw new WorkspaceError('INVALID_PATH', `A path may not contain a null byte: ${candidate}`);
  }
  if (hasTraversal(candidate)) {
    throw new WorkspaceError('INVALID_PATH', `Path traversal ('..') is not allowed: ${candidate}`);
  }

  const roots = options.roots.filter((root) => typeof root === 'string' && root.length > 0);
  if (roots.length === 0) {
    // Fail closed: no boundary to check against means no path is allowed.
    throw new WorkspaceError('PATH_OUTSIDE_WORKSPACE', `${candidate} is outside the folders you may manage`);
  }

  const base = options.baseDir ?? roots[0];
  const declared = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(base, candidate);
  const canonical = canonicaliseExistingPrefix(declared);

  const allowed = roots.map((root) => canonicaliseExistingPrefix(root));
  if (!allowed.some((root) => isInsideOrEqual(canonical, root))) {
    throw new WorkspaceError(
      'PATH_OUTSIDE_WORKSPACE',
      `${candidate} is outside the folders you may manage`,
      `Allowed: ${allowed.join(', ')}`,
    );
  }

  return canonical;
}
