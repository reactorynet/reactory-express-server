import fs from 'fs';
import path from 'path';
import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import logger from '@reactory/server-core/logging';
import {
  WorkspaceError,
  deriveWorkspaceName,
  findFolderIndex,
  parseWorkspaceFile,
  relativeFolderPath,
  renderWorkspaceFile,
  resolveFolderPath,
  toWorkspaceFolderPath,
  updateWorkspaceFolders,
  writeWorkspaceFile,
} from './workspaceFile';
import type { IWorkspaceFolderEntry } from './workspaceFile';
import type { WorkspaceRootSource } from './pathScope';
import {
  canonicaliseExistingPrefix,
  hasTraversal,
  isInsideOrEqual,
  isUnderAppDataRoot,
  resolveScopedPath,
  resolveWorkspaceRoot,
  workspaceHomeRoot,
  workspaceScopeRoots,
} from './pathScope';
import { aggregateGit, workspaceGit } from './git/read';
import type { IGitBranchList, IGitInfo, WorkspaceGitReader } from './git/read';
import * as items from './workspaceItem';

export * from './workspaceFile';
export * from './pathScope';
export * from './workspaceContent';
export * from './workspaceItem';
export * from './git/read';
export * from './git/runner';

export const WORKSPACE_SERVICE_ID = 'core.ReactoryWorkspaceService@1.0.0';

/* ------------------------------------------------------------------- views */

/** A folder of a workspace, as the client sees it. */
export interface IWorkspaceFolderView {
  __typename: 'ReactoryWorkspaceFolder';
  name: string;
  /** Absolute path: a relative entry resolved against the workspace file's folder. */
  path: string;
  /** The same folder relative to the workspace file's folder, with `/` separators. */
  relativePath: string;
  /** True when it is a folder on disk *and* inside a root this user may reach. */
  exists: boolean;
  /**
   * The repository holding this folder, or null when it is not git controlled
   * (or does not exist). `read()` leaves it null; `readWithGit()` fills it in.
   */
  git: IGitInfo | null;
}

/**
 * A `.code-workspace` file and its resolved folders. `git` is where WP-04 hangs
 * the aggregate git summary; it is null here, which the UI reads as "no git yet".
 */
export interface IWorkspaceView {
  __typename: 'ReactoryWorkspace';
  /** Absolute path of the file. */
  id: string;
  /** The file name without `.code-workspace`. */
  name: string;
  path: string;
  folders: IWorkspaceFolderView[];
  /** Roll-up of the folders' repositories, or null when none is one. */
  git: IGitInfo | null;
}

/** Where the create dialog should suggest a new workspace file goes (decision D4). */
export interface IWorkspaceRootView {
  __typename: 'ReactoryWorkspaceDefaultRoot';
  /** The suggested folder. */
  path: string;
  /** The configured base the suggestion is derived from. */
  root: string;
  source: WorkspaceRootSource;
  /** True when the folder, or the nearest folder that exists above it, can be written. */
  writable: boolean;
}

export interface IWorkspaceDeleteView {
  __typename: 'ReactoryWorkspaceDeleteSuccess';
  path: string;
  name: string;
}

export interface IWorkspaceFolderInput {
  name?: string | null;
  path: string;
}

export interface ICreateWorkspaceInput {
  name: string;
  /** A folder, or a path ending in `.code-workspace`. Defaults to the D4 root. */
  path?: string | null;
  folders?: IWorkspaceFolderInput[] | null;
}

/* ------------------------------------------------------------- environment */

/*
 * The root helpers — `resolveWorkspaceRoot`, `isUnderAppDataRoot`, and the
 * per-caller `workspaceHomeRoot` / `workspaceScopeRoots` — now live in
 * `pathScope.ts`, beside the confinement check that uses them, because
 * `ReactoryFileService` confines the files a workspace lists (`scope:
 * workspace`) against the same roots and the two must not drift apart.
 */

const isFile = (candidate: string): boolean => {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const isDirectory = (candidate: string): boolean => {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
};

/** True when the folder, or the nearest folder above it that exists, is writable. */
const isWritable = (target: string): boolean => {
  let current = path.resolve(target);
  for (;;) {
    if (fs.existsSync(current)) {
      try {
        fs.accessSync(current, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
};

/* ----------------------------------------------------------------- service */

/**
 * Reads, creates and edits `.code-workspace` files.
 *
 * A workspace is the user's file: it is read as JSONC, and a write replaces only
 * the `folders` array's byte range (D3). Nothing Reactory does here touches a
 * folder's contents — removing a folder from a workspace is metadata only (D5),
 * and deleting a workspace deletes the file and nothing else.
 *
 * Every path this service touches is confined first: inside the caller's own
 * home folder, or inside the per-user workspace root (see `pathScope.ts`).
 */
@service({
  id: WORKSPACE_SERVICE_ID,
  nameSpace: 'core',
  name: 'ReactoryWorkspaceService',
  version: '1.0.0',
  description: 'Reads, creates and edits .code-workspace files without rewriting them',
  serviceType: 'data',
  lifeCycle: 'instance',
})
export class ReactoryWorkspaceService implements Reactory.Service.IReactoryDefaultService {
  name = 'ReactoryWorkspaceService';
  nameSpace = 'core';
  version = '1.0.0';
  context: Reactory.Server.IReactoryContext;
  props: Reactory.Service.IReactoryServiceProps;
  /** The git reader. One shared cache by default; a test may hand in its own. */
  private readonly gitReader: WorkspaceGitReader;

  constructor(
    props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext,
    gitReader: WorkspaceGitReader = workspaceGit,
  ) {
    this.props = props;
    this.context = context;
    this.gitReader = gitReader;
  }

  onStartup(): Promise<void> {
    return Promise.resolve();
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    this.context = context;
    return true;
  }

  /* ------------------------------------------------------------ the scope */

  private userId(): string {
    const userId = this.context?.user?._id;
    if (!userId) {
      throw new WorkspaceError('INVALID_PATH', 'A signed-in user is required to manage workspaces');
    }
    return userId.toString();
  }

  /**
   * The home folder the file explorer already serves as `scope: "user"` — the
   * desktop home root, or the per-user folder under APP_DATA_ROOT when hosted.
   */
  private homeRoot(userId: string): string {
    return workspaceHomeRoot(userId, this.context?.partner?._id?.toString?.());
  }

  /** The roots this caller may reach — see `workspaceScopeRoots` in `pathScope.ts`. */
  private scopeRoots(userId: string): string[] {
    return workspaceScopeRoots(userId, this.context?.partner?._id?.toString?.());
  }

  /** Resolve and confine the path of an existing workspace file. */
  private workspaceFile(workspace: string, userId: string, roots: string[]): string {
    const filePath = resolveScopedPath(workspace, { roots, baseDir: this.homeRoot(userId) });
    if (!isFile(filePath)) {
      throw new WorkspaceError('WORKSPACE_NOT_FOUND', `No workspace file at ${workspace}`);
    }
    return filePath;
  }

  /* ------------------------------------------------------------- the view */

  private folderView(workspaceDir: string, entry: IWorkspaceFolderEntry, roots: string[]): IWorkspaceFolderView {
    const resolved = resolveFolderPath(workspaceDir, entry.path);
    const canonical = canonicaliseExistingPrefix(resolved);
    const label = typeof entry.name === 'string' ? entry.name.trim() : '';
    // `exists` is reported only for a folder this user could open anyway, so a
    // hand-written entry cannot be used to probe the existence of host paths.
    const reachable = roots.some((root) => isInsideOrEqual(canonical, canonicaliseExistingPrefix(root)));
    return {
      __typename: 'ReactoryWorkspaceFolder',
      name: label.length > 0 ? label : path.basename(resolved),
      path: resolved,
      relativePath: relativeFolderPath(workspaceDir, resolved),
      exists: reachable && isDirectory(canonical),
      git: null,
    };
  }

  private viewOf(workspaceFilePath: string, content: string, roots: string[]): IWorkspaceView {
    const { entries } = parseWorkspaceFile(content);
    const workspaceDir = path.dirname(workspaceFilePath);
    return {
      __typename: 'ReactoryWorkspace',
      id: workspaceFilePath,
      name: deriveWorkspaceName(workspaceFilePath),
      path: workspaceFilePath,
      folders: entries.map((entry) => this.folderView(workspaceDir, entry, roots)),
      git: null,
    };
  }

  /* --------------------------------------------------------- reading a file */

  /** Read a workspace file. `refresh` is accepted by the API; every read is from disk. */
  read(workspace: string): IWorkspaceView {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);
    return this.viewOf(filePath, fs.readFileSync(filePath, 'utf8'), roots);
  }

  /* -------------------------------------------------------------- git reads */

  /**
   * The workspace with each folder's git state filled in.
   *
   * Git state belongs to a repository root (Q1): a folder that is a plain
   * directory containing repositories reports `git: null`, and each repository
   * inside it reports its own when it is expanded through `gitInfo`.
   *
   * Reading a workspace file has nothing to do with git, so a host without git
   * — or a folder git cannot read — degrades to `git: null` here. The explicit
   * git queries report `GIT_UNAVAILABLE` themselves.
   */
  async readWithGit(workspace: string): Promise<IWorkspaceView> {
    const view = this.read(workspace);
    const roots = this.scopeRoots(this.userId());
    const folders = await Promise.all(
      view.folders.map(async (folder) => ({
        ...folder,
        git: folder.exists ? await this.folderGit(folder.path, roots) : null,
      })),
    );
    return { ...view, folders, git: aggregateGit(folders) };
  }

  /**
   * The repository holding `folderPath`, or null when it is not git controlled.
   *
   * `GIT_UNAVAILABLE` — no git on this host, or a repository git cannot read
   * (a corrupt index, a checkout too large to `status`) — degrades to null and a
   * warning: one unreadable folder must not fail the workspace the user opened.
   * The explicit git queries report the code instead.
   */
  private async folderGit(folderPath: string, roots: string[]): Promise<IGitInfo | null> {
    const canonical = canonicaliseExistingPrefix(folderPath);
    const reachable = roots.some((root) => isInsideOrEqual(canonical, canonicaliseExistingPrefix(root)));
    // Nothing outside the folders this user may reach is ever handed to git.
    if (!reachable) return null;
    try {
      return await this.gitReader.info(canonical);
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === 'GIT_UNAVAILABLE') {
        logger.warn(
          `ReactoryWorkspaceService: git state for ${canonical} is omitted: ${err.message}${err.details ? ` (${err.details})` : ''}`,
        );
        return null;
      }
      throw err;
    }
  }

  /**
   * The git state of the repository holding `path`, which must be inside one of
   * the workspace's folders. This is what answers "is this child folder a
   * repository of its own?" (Q1) and what a nested-repo badge is drawn from.
   */
  async gitInfo(workspace: string, path: string): Promise<IGitInfo> {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);
    const directory = this.workspaceDirectory(filePath, path, roots);
    const info = await this.gitReader.info(directory);
    if (!info) {
      throw new WorkspaceError('NOT_A_GIT_REPO', `${path} is not inside a git repository`, directory);
    }
    return info;
  }

  /** The local and remote-tracking branches of the repository holding `folder`. */
  async gitBranches(workspace: string, folder: string): Promise<IGitBranchList> {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);
    const directory = this.workspaceDirectory(filePath, folder, roots);
    const root = await this.gitReader.repositoryRoot(directory);
    if (!root) {
      throw new WorkspaceError('NOT_A_GIT_REPO', `${folder} is not inside a git repository`, directory);
    }
    return this.gitReader.branches(directory);
  }

  /**
   * Resolve one path named against a workspace (`path` or `folder` argument) to
   * a directory inside one of the folders the workspace lists.
   *
   * The path may be a folder's label, the path string the file stores, or any
   * absolute or workspace-relative path inside a listed folder. It is confined
   * twice: it must lie inside a folder the workspace lists *and* inside a root
   * this user may reach, so a hand-written entry pointing at `/etc` cannot be
   * used to run git on the host.
   */
  private workspaceDirectory(filePath: string, input: string, roots: string[]): string {
    const requested = (input ?? '').trim();
    if (requested.length === 0) {
      throw new WorkspaceError('INVALID_PATH', 'A path is required');
    }

    const workspaceDir = path.dirname(filePath);
    const { entries } = parseWorkspaceFile(fs.readFileSync(filePath, 'utf8'));
    const listed = entries.map((entry) => ({
      entry,
      resolved: canonicaliseExistingPrefix(resolveFolderPath(workspaceDir, entry.path)),
    }));
    const reachable = listed.filter((item) =>
      roots.some((root) => isInsideOrEqual(item.resolved, canonicaliseExistingPrefix(root))),
    );

    const named = reachable.find(({ entry }) => {
      const label = typeof entry.name === 'string' ? entry.name.trim() : '';
      return entry.path === requested || (label.length > 0 && label === requested);
    });

    const directory = named
      ? named.resolved
      : resolveScopedPath(requested, {
          roots: reachable.map((item) => item.resolved),
          baseDir: workspaceDir,
        });

    if (!isDirectory(directory)) {
      throw new WorkspaceError('FOLDER_MISSING', `${requested} is not a folder on disk`, directory);
    }
    return directory;
  }

  /**
   * The one folder a workspace-scoped item operation may touch (WP-03, D5): a
   * folder this workspace lists and this caller can reach.
   *
   * `folder` names it as the file does — the path string it stores, or the label
   * it gives — or by the absolute path the read model returns. A path that is
   * not exactly one of those folders (a subdirectory of one, say) is
   * `FOLDER_MISSING`: an item operation is confined to a workspace folder, not
   * to whatever a caller can spell inside it.
   */
  private workspaceFolderRoot(filePath: string, folder: string, roots: string[]): string {
    const requested = typeof folder === 'string' ? folder.trim() : '';
    if (requested.length === 0) {
      throw new WorkspaceError('INVALID_PATH', 'A workspace folder is required');
    }
    if (hasTraversal(requested)) {
      throw new WorkspaceError('INVALID_PATH', `Path traversal ('..') is not allowed: ${requested}`);
    }

    const workspaceDir = path.dirname(filePath);
    const { entries } = parseWorkspaceFile(fs.readFileSync(filePath, 'utf8'));
    const listed = entries
      .map((entry) => ({
        entry,
        resolved: canonicaliseExistingPrefix(resolveFolderPath(workspaceDir, entry.path)),
      }))
      .filter((item) =>
        roots.some((root) => isInsideOrEqual(item.resolved, canonicaliseExistingPrefix(root))),
      );

    const named = listed.find(({ entry }) => {
      const label = typeof entry.name === 'string' ? entry.name.trim() : '';
      return entry.path === requested || (label.length > 0 && label === requested);
    });

    // Not named: it may still be one of the folders spelled as an absolute path.
    // `resolveScopedPath` confines it to the folders the workspace lists, and it
    // is accepted only when it lands on one of them.
    const resolved = named
      ? named.resolved
      : resolveScopedPath(requested, { roots: listed.map((item) => item.resolved), baseDir: workspaceDir });

    if (!named && !listed.some((item) => item.resolved === resolved)) {
      throw new WorkspaceError('FOLDER_MISSING', `${requested} is not a folder of this workspace`, resolved);
    }
    if (!isDirectory(resolved)) {
      throw new WorkspaceError('FOLDER_MISSING', `${requested} is not a folder on disk`, resolved);
    }
    return resolved;
  }

  /**
   * Run one item operation and return the workspace as it is now.
   *
   * The workspace file is deliberately not written by any of these: adding or
   * removing a folder is metadata (D5), and editing what is inside a folder is
   * not the workspace file's business. What the caller gets back is the same
   * `ReactoryWorkspace` view every other mutation returns.
   */
  private itemOperation(
    workspace: string,
    folder: string,
    run: (folderRoot: string) => unknown,
  ): IWorkspaceView {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);
    const folderRoot = this.workspaceFolderRoot(filePath, folder, roots);
    run(folderRoot);
    return this.viewOf(filePath, fs.readFileSync(filePath, 'utf8'), roots);
  }

  /** The folder the create dialog should suggest. */
  defaultRoot(): IWorkspaceRootView {
    const userId = this.userId();
    const { path: rootPath, root, source } = resolveWorkspaceRoot(userId);
    if (isUnderAppDataRoot(rootPath)) {
      throw new WorkspaceError(
        'INVALID_PATH',
        'The workspace root must not be inside APP_DATA_ROOT',
        `APP_DATA_ROOT is published anonymously by the CDN, so a workspace file placed there would be readable by anyone. Set REACTOR_WORKSPACE_ROOT to a folder outside ${process.env.APP_DATA_ROOT}.`,
      );
    }
    return {
      __typename: 'ReactoryWorkspaceDefaultRoot',
      path: rootPath,
      root,
      source,
      writable: isWritable(rootPath),
    };
  }

  /* ---------------------------------------------------------------- writes */

  /**
   * One folder entry for the file: confined, required to exist, and stored
   * relative (`./name`) when it sits inside the workspace file's own folder.
   */
  private entryForFolder(
    workspaceDir: string,
    folder: IWorkspaceFolderInput,
    roots: string[],
  ): { entry: IWorkspaceFolderEntry; resolved: string } {
    const requested = typeof folder?.path === 'string' ? folder.path.trim() : '';
    if (requested.length === 0) {
      throw new WorkspaceError('INVALID_PATH', 'A folder path is required');
    }
    const canonical = resolveScopedPath(requested, { roots, baseDir: workspaceDir });
    if (!isDirectory(canonical)) {
      throw new WorkspaceError('FOLDER_MISSING', `${requested} is not a folder on disk`, canonical);
    }
    const label = typeof folder.name === 'string' ? folder.name.trim() : '';
    return {
      entry: {
        name: label.length > 0 ? label : path.basename(canonical),
        path: toWorkspaceFolderPath(workspaceDir, canonical),
      },
      resolved: canonical,
    };
  }

  /**
   * Create a new workspace file.
   *
   * `name` names the file. `path` is either the `.code-workspace` file to write
   * or the folder to write it in; left out, the D4 root is used. The file is
   * never overwritten — an existing file is refused.
   */
  create(input: ICreateWorkspaceInput): IWorkspaceView {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const root = resolveWorkspaceRoot(userId);

    const name = (input.name ?? '').trim();
    if (name.length === 0) {
      throw new WorkspaceError('INVALID_PATH', 'A workspace name is required');
    }
    if (/[\\/\0]/.test(name)) {
      throw new WorkspaceError('INVALID_PATH', `A workspace name may not contain a path separator: ${name}`);
    }

    const requested = (input.path ?? '').trim();
    let target: string;
    if (requested.length > 0) {
      const resolved = resolveScopedPath(requested, { roots, baseDir: root.path });
      target = /\.code-workspace$/i.test(resolved) ? resolved : path.join(resolved, `${name}.code-workspace`);
    } else {
      target = path.join(root.path, `${name}.code-workspace`);
      if (isUnderAppDataRoot(target)) {
        throw new WorkspaceError(
          'INVALID_PATH',
          'The workspace root must not be inside APP_DATA_ROOT',
          `Set REACTOR_WORKSPACE_ROOT to a folder outside ${process.env.APP_DATA_ROOT}; APP_DATA_ROOT is published anonymously by the CDN.`,
        );
      }
    }

    if (fs.existsSync(target)) {
      throw new WorkspaceError('WORKSPACE_INVALID', `A file already exists at ${target}`);
    }

    const workspaceDir = path.dirname(target);
    const entries: IWorkspaceFolderEntry[] = [];
    const seen: string[] = [];
    (input.folders ?? []).forEach((folder) => {
      const { entry, resolved } = this.entryForFolder(workspaceDir, folder, roots);
      if (seen.includes(resolved)) {
        throw new WorkspaceError('FOLDER_DUPLICATE', `${folder.path} is listed more than once`, resolved);
      }
      seen.push(resolved);
      entries.push(entry);
    });

    const content = renderWorkspaceFile(entries);
    fs.mkdirSync(workspaceDir, { recursive: true });
    writeWorkspaceFile(target, content);
    return this.viewOf(target, content, roots);
  }

  /** Add a folder to an existing workspace. Only the `folders` array is written. */
  addFolder(workspace: string, folder: IWorkspaceFolderInput): IWorkspaceView {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);
    const workspaceDir = path.dirname(filePath);
    const text = fs.readFileSync(filePath, 'utf8');
    const { entries } = parseWorkspaceFile(text);

    const { entry, resolved } = this.entryForFolder(workspaceDir, folder, roots);
    if (findFolderIndex(entries, workspaceDir, resolved, canonicaliseExistingPrefix) !== -1) {
      throw new WorkspaceError('FOLDER_EXISTS', `${folder.path} is already part of this workspace`);
    }

    const next = updateWorkspaceFolders(text, [...entries, entry]);
    writeWorkspaceFile(filePath, next);
    return this.viewOf(filePath, next, roots);
  }

  /**
   * Remove a folder from a workspace (decision D5).
   *
   * This is metadata only: the entry leaves the `folders` array and nothing on
   * disk is deleted. The folder is matched by its resolved path, so either the
   * absolute path from the read model or the string the file stores works.
   */
  removeFolder(workspace: string, folderPath: string): IWorkspaceView {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);
    const workspaceDir = path.dirname(filePath);
    const text = fs.readFileSync(filePath, 'utf8');
    const { entries } = parseWorkspaceFile(text);

    const requested = (folderPath ?? '').trim();
    if (requested.length === 0) {
      throw new WorkspaceError('INVALID_PATH', 'A folder path is required');
    }
    if (hasTraversal(requested)) {
      throw new WorkspaceError('INVALID_PATH', `Path traversal ('..') is not allowed: ${requested}`);
    }

    const index = findFolderIndex(entries, workspaceDir, requested, canonicaliseExistingPrefix);
    if (index === -1) {
      throw new WorkspaceError('FOLDER_MISSING', `${requested} is not part of this workspace`);
    }

    const next = updateWorkspaceFolders(
      text,
      entries.filter((_, position) => position !== index),
    );
    writeWorkspaceFile(filePath, next);
    return this.viewOf(filePath, next, roots);
  }

  /**
   * Delete a workspace: the `.code-workspace` file, and nothing else. The
   * folders it listed are left exactly as they are.
   *
   * Refuses a path that is not a `.code-workspace` file, and a file that does
   * not parse as a workspace, so a mistaken path cannot delete another file.
   */
  deleteWorkspace(workspace: string): IWorkspaceDeleteView {
    const userId = this.userId();
    const roots = this.scopeRoots(userId);
    const filePath = this.workspaceFile(workspace, userId, roots);

    if (!/\.code-workspace$/i.test(filePath)) {
      throw new WorkspaceError('WORKSPACE_INVALID', `${workspace} is not a .code-workspace file`);
    }
    // Reading it first means a file that is not a workspace is never unlinked.
    parseWorkspaceFile(fs.readFileSync(filePath, 'utf8'));

    const name = deriveWorkspaceName(filePath);
    fs.unlinkSync(filePath);
    return { __typename: 'ReactoryWorkspaceDeleteSuccess', path: filePath, name };
  }

  /* ------------------------------------------------------------- item CRUD */

  /*
   * WP-03 (decision D5): what is *inside* a workspace folder. Removing a folder
   * from a workspace is metadata only, so deleting on disk is these four, and
   * they are confined to one folder the workspace lists (see
   * `workspaceItem.ts`). The legacy `ReactoryCreateFolder`,
   * `ReactoryDeleteFolder` and `ReactoryMoveItem` resolvers are not used here
   * and are not fixed by this feature: they hard-code a folder under
   * APP_DATA_ROOT and bypass `pathScope`, so nothing may route through them.
   */

  /**
   * Create a folder inside one of the workspace's folders.
   *
   * `folder` is the workspace folder, `path` the folder to create the new one
   * in (absolute, or relative to `folder` — `.` and a blank path both mean the
   * workspace folder itself), `name` its leaf name.
   */
  createFolder(workspace: string, folder: string, path: string, name: string): IWorkspaceView {
    return this.itemOperation(workspace, folder, (folderRoot) => items.createFolder(folderRoot, path, name));
  }

  /**
   * Create a file inside one of the workspace's folders. `content` is written
   * as it stands; left out, the file is created empty. An existing file is
   * never overwritten.
   */
  createFile(
    workspace: string,
    folder: string,
    path: string,
    name: string,
    content?: string | null,
  ): IWorkspaceView {
    return this.itemOperation(workspace, folder, (folderRoot) =>
      items.createFile(folderRoot, path, name, content),
    );
  }

  /**
   * Rename a file or folder inside one of the workspace's folders, in the
   * folder it already sits in. `path` is the item to rename, `name` its new
   * leaf name. A symlink is never renamed.
   */
  renameItem(workspace: string, folder: string, path: string, name: string): IWorkspaceView {
    return this.itemOperation(workspace, folder, (folderRoot) => items.renameItem(folderRoot, path, name));
  }

  /**
   * Delete a file or folder inside one of the workspace's folders.
   *
   * A folder that still holds something is refused with `DIRECTORY_NOT_EMPTY`
   * unless `recursive` is true. Nothing is removed when it is refused, and a
   * symlink is unlinked rather than followed. A workspace folder itself is not
   * deleted here: that is `ReactoryRemoveWorkspaceFolder` (metadata only) and a
   * deliberate action outside the workspace.
   */
  deleteItem(workspace: string, folder: string, path: string, recursive?: boolean | null): IWorkspaceView {
    return this.itemOperation(workspace, folder, (folderRoot) => items.deleteItem(folderRoot, path, recursive));
  }
}

export default ReactoryWorkspaceService;
