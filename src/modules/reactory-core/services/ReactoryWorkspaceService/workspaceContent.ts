import fs from 'fs';
import path from 'path';
import { WorkspaceError, parseWorkspaceFile, resolveFolderPath } from './workspaceFile';
import { resolveScopedPath, workspaceHomeRoot, workspaceScopeRoots } from './pathScope';

/**
 * `scope: "workspace"` for the `<File />` editor (WP-02, finding F3).
 *
 * The file explorer could already *list* a workspace folder that sits outside
 * the caller's home — `getUserFiles` confines to the workspace's own folders —
 * but content could not be read or written, because `resolveContentPath` confines
 * `scope: "user"` to the home root. A workspace folder outside home therefore
 * listed and then failed to preview, and on a hosted install (where the home
 * root is under APP_DATA_ROOT, not `os.homedir()`) that was every workspace file.
 *
 * The authority for this scope is the workspace file's own folder allow-list:
 *
 *   1. the `.code-workspace` file must be one the caller may reach at all —
 *      inside their home folder or their own `REACTOR_WORKSPACE_ROOT/<userId>`
 *      (the same roots WP-01 confines workspace management to, so another user's
 *      workspace file can never be named here);
 *   2. the candidate file is then confined to the folders that file lists, with
 *      `..` refused before resolution, both sides realpathed, and the candidate
 *      required to sit inside one of the folders (see `pathScope.ts`).
 *
 * A folder listed in a workspace may legitimately be outside the caller's home —
 * that is the whole point of the feature — so the folder list, not the home
 * root, is the boundary once the workspace file itself has been authorised.
 */

export interface IWorkspaceCaller {
  /** The signed-in user whose workspaces are in play. */
  userId: string;
  /** The partner under which the caller's home folder is laid out (hosted installs). */
  partnerId?: string | null;
}

export interface IResolvedWorkspace {
  /** Canonical path of the `.code-workspace` file. */
  filePath: string;
  /** Canonical paths of the folders it lists, in file order. May be empty. */
  folders: string[];
}

const isFile = (candidate: string): boolean => {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

/**
 * Resolve and authorise the `.code-workspace` file, and read its folder list.
 *
 * Throws a `WorkspaceError`: `INVALID_PATH` for a blank path, a null byte or a
 * `..` segment; `PATH_OUTSIDE_WORKSPACE` when the file is not one this caller
 * may reach; `WORKSPACE_NOT_FOUND` when nothing is there; `WORKSPACE_INVALID`
 * when it does not parse as a workspace.
 */
export function resolveWorkspaceReference(workspace: string, caller: IWorkspaceCaller): IResolvedWorkspace {
  if (typeof caller?.userId !== 'string' || caller.userId.length === 0) {
    throw new WorkspaceError('INVALID_PATH', 'A signed-in user is required to reach a workspace');
  }

  const roots = workspaceScopeRoots(caller.userId, caller.partnerId);
  const filePath = resolveScopedPath(workspace, {
    roots,
    baseDir: workspaceHomeRoot(caller.userId, caller.partnerId),
  });

  if (!isFile(filePath)) {
    throw new WorkspaceError('WORKSPACE_NOT_FOUND', `No workspace file at ${workspace}`);
  }

  const { entries } = parseWorkspaceFile(fs.readFileSync(filePath, 'utf8'));
  const workspaceDir = path.dirname(filePath);
  return {
    filePath,
    folders: entries.map((entry) => resolveFolderPath(workspaceDir, entry.path)),
  };
}

/**
 * Resolve one file path against a workspace's folder allow-list.
 *
 * Returns the canonical path — the spelling every file operation must use, so a
 * symlinked home (`/var` -> `/private/var`) still compares equal to its folder.
 *
 * `INVALID_PATH` for a blank path, a null byte or `..`; `PATH_OUTSIDE_WORKSPACE`
 * for a path outside every folder, including one that only leaves a folder
 * through a symlink; `WORKSPACE_NOT_FOUND` / `WORKSPACE_INVALID` /
 * `PATH_OUTSIDE_WORKSPACE` from the workspace file itself.
 */
export function resolveWorkspaceContentPath(
  inputPath: string,
  workspace: string,
  caller: IWorkspaceCaller,
): string {
  const requested = typeof workspace === 'string' ? workspace.trim() : '';
  if (requested.length === 0) {
    throw new WorkspaceError('INVALID_PATH', 'A workspace is required for scope "workspace"');
  }

  const { folders } = resolveWorkspaceReference(requested, caller);

  // `baseDir` only matters for a relative path; a listed workspace folder is the
  // first thing such a path could mean. `resolveScopedPath` fails closed when
  // the workspace lists no folders at all.
  return resolveScopedPath(inputPath, { roots: folders, baseDir: folders[0] });
}
