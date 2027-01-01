import fs from 'fs';
import path from 'path';
import { WorkspaceError } from './workspaceFile';
import { canonicaliseExistingPrefix, hasTraversal, isInsideOrEqual } from './pathScope';

/**
 * Item CRUD inside a workspace folder (WP-03, decision D5).
 *
 * Removing a folder from a workspace is metadata only (WP-01). Deleting
 * something *on disk* is a separate, explicit action, and it lives here: four
 * confined operations that only ever touch a path inside one folder the
 * workspace lists.
 *
 * The legacy `ReactoryCreateFolder` / `ReactoryDeleteFolder` /
 * `ReactoryMoveItem` resolvers are not used and not fixed here: they hard-code
 * a folder under `APP_DATA_ROOT` and bypass `pathScope` entirely, so nothing in
 * this feature may reach them.
 *
 * Confinement — one folder, proved three ways:
 *
 *   1. the path is expressed relative to the folder root (see
 *      `relativeSegments`), so the folder is the boundary by construction: an
 *      absolute path that lies outside it has no ancestor that resolves to the
 *      root and is refused as `PATH_OUTSIDE_WORKSPACE`;
 *   2. `..` is refused before resolution (because `path.resolve` would quietly
 *      collapse it) and a null byte is refused too;
 *   3. every existing component from the root down to the leaf is `lstat`ed and
 *      a symbolic link anywhere in the chain is refused. `fs.realpath` would
 *      resolve the link *for* us — which is the right defence against an
 *      escape, and the wrong behaviour for a delete: it would remove the link's
 *      target while the link the user clicked stayed behind. Nothing here
 *      follows a symlink, and the leaf is `lstat`ed, never `stat`ed.
 *
 * Every refusal is a `WorkspaceError` with a code the client acts on.
 */

/* ------------------------------------------------------------------- names */

/**
 * The rules for a leaf name: it is one segment, spelled as given.
 *
 * A name that spans segments (`a/b`, `a\b`), names a directory it cannot mean
 * (`.` / `..`), or carries a null byte is `INVALID_NAME`. Surrounding
 * whitespace is refused rather than trimmed — silently renaming `" notes "` to
 * `notes` would put a file somewhere the user did not ask for.
 */
export function validateItemName(name: string): string {
  const candidate = typeof name === 'string' ? name : '';
  if (candidate.length === 0) {
    throw new WorkspaceError('INVALID_NAME', 'A name is required');
  }
  if (candidate.includes('\0')) {
    throw new WorkspaceError('INVALID_NAME', 'A name may not contain a null byte');
  }
  if (candidate !== candidate.trim()) {
    throw new WorkspaceError(
      'INVALID_NAME',
      `A name may not begin or end with whitespace: "${candidate}"`,
    );
  }
  if (/[\\/]/.test(candidate)) {
    throw new WorkspaceError(
      'INVALID_NAME',
      `A name may not contain a path separator: ${candidate}`,
    );
  }
  if (candidate === '.' || candidate === '..') {
    throw new WorkspaceError('INVALID_NAME', `"${candidate}" is not a name`);
  }
  return candidate;
}

/* ------------------------------------------------------------------- paths */

/** `lstat`, or null when there is nothing there. Never follows a symlink. */
const lstatOrNull = (target: string): fs.Stats | null => {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
};

/**
 * The segments below the folder root that `input` names.
 *
 * A relative path is simply resolved against the root. An absolute path may be
 * spelled through a symlink above the root (macOS `/var` -> `/private/var`, a
 * symlinked checkout) because that is the spelling the caller read out of the
 * workspace file; walking up until an ancestor resolves to the root recovers
 * the segments *below* it without accepting anything outside it. A path that
 * has no such ancestor is outside the folder: `null`.
 */
function relativeSegments(root: string, input: string): string[] | null {
  if (isInsideOrEqual(input, root)) {
    const relative = path.relative(root, input);
    return relative.length === 0 ? [] : relative.split(path.sep).filter((segment) => segment.length > 0);
  }

  const segments: string[] = [];
  let current = input;
  for (;;) {
    if (canonicaliseExistingPrefix(current) === root) return segments;
    const parent = path.dirname(current);
    if (parent === current) return null;
    segments.unshift(path.basename(current));
    current = parent;
  }
}

/** One path inside a workspace folder, resolved. */
export interface IItemTarget {
  /** The path, spelled relative to the canonical folder root. The path to act on. */
  path: string;
  /** The `lstat` of the target, or null when nothing is there. */
  stats: fs.Stats | null;
  /** True when something — a file, a folder or a symlink — is there. */
  exists: boolean;
}

/**
 * Resolve one path inside `folderRoot` (which must be canonical) and confine
 * it to that folder.
 *
 * `INVALID_PATH` for a null byte or a `..` segment; `PATH_OUTSIDE_WORKSPACE`
 * for a path outside the folder, or one reached through a symbolic link.
 * A blank path and `.` both mean the folder itself.
 */
export function resolveItemTarget(folderRoot: string, input: string): IItemTarget {
  const root = canonicaliseExistingPrefix(folderRoot);
  const candidate = typeof input === 'string' ? input.trim() : '';

  if (candidate.includes('\0')) {
    throw new WorkspaceError('INVALID_PATH', 'A path may not contain a null byte');
  }
  if (hasTraversal(candidate)) {
    throw new WorkspaceError('INVALID_PATH', `Path traversal ('..') is not allowed: ${candidate}`);
  }

  let segments: string[] | null;
  if (candidate.length === 0) {
    segments = [];
  } else if (path.isAbsolute(candidate)) {
    segments = relativeSegments(root, path.normalize(candidate));
  } else {
    const joined = path.resolve(root, candidate);
    segments = isInsideOrEqual(joined, root)
      ? path.relative(root, joined).split(path.sep).filter((segment) => segment.length > 0)
      : null;
  }

  if (segments === null) {
    throw new WorkspaceError(
      'PATH_OUTSIDE_WORKSPACE',
      `${candidate} is outside the workspace folder`,
      `Allowed: ${root}`,
    );
  }

  // Every existing component from the root down is checked with `lstat`: a
  // symlink anywhere in the chain is a path this operation will not walk.
  let target = root;
  segments.forEach((segment) => {
    target = path.join(target, segment);
    const stats = lstatOrNull(target);
    if (stats?.isSymbolicLink()) {
      throw new WorkspaceError(
        'PATH_OUTSIDE_WORKSPACE',
        `Symbolic links are not followed: ${candidate}`,
        target,
      );
    }
  });

  if (!isInsideOrEqual(target, root)) {
    throw new WorkspaceError('PATH_OUTSIDE_WORKSPACE', `${candidate} is outside the workspace folder`);
  }

  // Belt and braces: with no symlink in the chain the canonical spelling is the
  // one we built, so any disagreement means the path escaped the folder.
  if (!isInsideOrEqual(canonicaliseExistingPrefix(target), root)) {
    throw new WorkspaceError(
      'PATH_OUTSIDE_WORKSPACE',
      `${candidate} is outside the workspace folder`,
      `Allowed: ${root}`,
    );
  }

  const stats = lstatOrNull(target);
  return { path: target, stats, exists: stats !== null };
}

/** The folder a create writes into: it must exist, and it must be a folder. */
function creationParent(folderRoot: string, input: string): IItemTarget {
  const parent = resolveItemTarget(folderRoot, input);
  if (!parent.exists) {
    throw new WorkspaceError(
      'ITEM_NOT_FOUND',
      `${input} does not exist`,
      `Nothing to create in at ${parent.path}`,
    );
  }
  if (!parent.stats.isDirectory()) {
    throw new WorkspaceError('INVALID_PATH', `${input} is not a folder`, parent.path);
  }
  return parent;
}

/* -------------------------------------------------------------- operations */

/**
 * Create a folder called `name` inside `path` (a folder of the workspace).
 * Returns the path that was created.
 */
export function createFolder(folderRoot: string, input: string, name: string): string {
  const leaf = validateItemName(name);
  const parent = creationParent(folderRoot, input);
  const target = path.join(parent.path, leaf);

  if (lstatOrNull(target) !== null) {
    throw new WorkspaceError('ITEM_EXISTS', `${leaf} already exists in ${parent.path}`, target);
  }

  try {
    fs.mkdirSync(target);
  } catch (err) {
    // A folder that appeared between the check and the call.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new WorkspaceError('ITEM_EXISTS', `${leaf} already exists in ${parent.path}`, target);
    }
    throw err;
  }
  return target;
}

/**
 * Create a file called `name` inside `path`, with `content` (empty when it is
 * left out). Returns the path that was created.
 *
 * `wx` makes the create itself refuse to overwrite, so a file that appears
 * between the check and the write is never truncated.
 */
export function createFile(
  folderRoot: string,
  input: string,
  name: string,
  content?: string | null,
): string {
  const leaf = validateItemName(name);
  const parent = creationParent(folderRoot, input);
  const target = path.join(parent.path, leaf);

  if (lstatOrNull(target) !== null) {
    throw new WorkspaceError('ITEM_EXISTS', `${leaf} already exists in ${parent.path}`, target);
  }

  const body = typeof content === 'string' ? content : '';
  try {
    fs.writeFileSync(target, body, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new WorkspaceError('ITEM_EXISTS', `${leaf} already exists in ${parent.path}`, target);
    }
    throw err;
  }
  return target;
}

/** True when two `lstat` results are the same entry (case-insensitive rename). */
const isSameEntry = (left: fs.Stats | null, right: fs.Stats | null): boolean =>
  left !== null && right !== null && left.ino === right.ino && left.dev === right.dev;

/**
 * Rename the item at `input` to `name`, in the folder it is already in.
 * Returns the new path.
 *
 * A rename onto something else is `ITEM_EXISTS`. A rename that only changes the
 * case of the name is allowed on a case-insensitive filesystem, where the
 * target "exists" as the source itself.
 */
export function renameItem(folderRoot: string, input: string, name: string): string {
  const leaf = validateItemName(name);
  const source = resolveItemTarget(folderRoot, input);

  if (!source.exists) {
    throw new WorkspaceError('ITEM_NOT_FOUND', `${input} does not exist`, source.path);
  }
  if (source.path === canonicaliseExistingPrefix(folderRoot)) {
    throw new WorkspaceError(
      'INVALID_PATH',
      'A workspace folder itself cannot be renamed here',
      'Remove the folder from the workspace instead — that is metadata only — or rename it outside the workspace.',
    );
  }

  const target = path.join(path.dirname(source.path), leaf);
  if (target === source.path) return source.path;

  const existing = lstatOrNull(target);
  if (existing !== null && !isSameEntry(source.stats, existing)) {
    throw new WorkspaceError('ITEM_EXISTS', `${leaf} already exists`, target);
  }

  fs.renameSync(source.path, target);
  return target;
}

/**
 * Delete the item at `input`.
 *
 * A folder that still holds something is refused with `DIRECTORY_NOT_EMPTY`
 * unless `recursive` is true: nothing is removed while the caller has not said
 * it means the contents too. The walk never follows a symlink — a link is
 * unlinked, its target is left alone.
 */
export function deleteItem(folderRoot: string, input: string, recursive?: boolean | null): string {
  const item = resolveItemTarget(folderRoot, input);

  if (!item.exists) {
    throw new WorkspaceError('ITEM_NOT_FOUND', `${input} does not exist`, item.path);
  }
  if (item.path === canonicaliseExistingPrefix(folderRoot)) {
    throw new WorkspaceError(
      'INVALID_PATH',
      'A workspace folder itself cannot be deleted here',
      'Remove the folder from the workspace (metadata only) and delete it outside the workspace, or delete what is inside it.',
    );
  }

  if (item.stats.isDirectory()) {
    const children = fs.readdirSync(item.path);
    if (children.length > 0 && recursive !== true) {
      throw new WorkspaceError(
        'DIRECTORY_NOT_EMPTY',
        `${item.path} is not empty`,
        `${children.length} entr${children.length === 1 ? 'y' : 'ies'} would be deleted; pass recursive: true to delete them too.`,
      );
    }
    if (recursive === true) removeTree(item.path);
    else fs.rmdirSync(item.path);
    return item.path;
  }

  fs.unlinkSync(item.path);
  return item.path;
}

/**
 * Remove a directory and everything in it without following a symlink: a link
 * is unlinked, never descended into. `fs.rmSync` post-dates this repository's
 * `@types/node`, so the walk is spelled out.
 */
function removeTree(directory: string): void {
  fs.readdirSync(directory).forEach((entry) => {
    const child = path.join(directory, entry);
    const stats = fs.lstatSync(child);
    if (stats.isDirectory()) removeTree(child);
    else fs.unlinkSync(child);
  });
  fs.rmdirSync(directory);
}
