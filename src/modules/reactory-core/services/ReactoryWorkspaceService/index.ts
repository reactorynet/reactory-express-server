import fs from 'fs';
import os from 'os';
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
import { canonicaliseExistingPrefix, hasTraversal, isInsideOrEqual, resolveScopedPath } from './pathScope';

export * from './workspaceFile';
export * from './pathScope';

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
  git: null;
}

export type WorkspaceRootSource = 'desktop-home' | 'reactor-workspace-root' | 'hosted-home';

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

const isDesktop = (): boolean => process.env.IS_DESKTOP_INSTALL === 'true';

/**
 * The desktop home root, computed exactly as `ReactoryFileService` computes it
 * so a workspace path resolves the same way in both places.
 */
const desktopHome = (): string => {
  const defaultHome = process.env.REACTOR_DESKTOP_ROOT
    ? path.join(os.homedir(), process.env.REACTOR_DESKTOP_ROOT)
    : os.homedir();
  return process.env.REACTOR_HOME_PATH || defaultHome;
};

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

/**
 * The folder new workspace files are suggested in (decision D4): `~/.reactor/workspaces`
 * on a desktop install, `REACTOR_WORKSPACE_ROOT/<userId>` on a hosted one.
 *
 * The root is never chosen under `APP_DATA_ROOT`: `express.static` publishes all
 * of that tree anonymously through the CDN, so a workspace file placed there
 * would be readable by anyone who guessed the URL.
 */
export function resolveWorkspaceRoot(userId: string): { path: string; root: string; source: WorkspaceRootSource } {
  if (isDesktop()) {
    const root = path.join(desktopHome(), '.reactor', 'workspaces');
    return { path: root, root, source: 'desktop-home' };
  }
  const configured = (process.env.REACTOR_WORKSPACE_ROOT ?? '').trim();
  if (configured.length > 0) {
    return { path: path.join(configured, userId), root: configured, source: 'reactor-workspace-root' };
  }
  // No REACTOR_WORKSPACE_ROOT: fall back to the server user's home, which is
  // outside APP_DATA_ROOT on a normal install. `defaultRoot()` refuses it when
  // it is not.
  const root = path.join(os.homedir(), '.reactor', 'workspaces');
  return { path: path.join(root, userId), root, source: 'hosted-home' };
}

/** True when the path sits under `APP_DATA_ROOT`, which the CDN serves anonymously. */
export function isUnderAppDataRoot(candidate: string): boolean {
  const appDataRoot = (process.env.APP_DATA_ROOT ?? '').trim();
  if (appDataRoot.length === 0) return false;
  return isInsideOrEqual(canonicaliseExistingPrefix(candidate), canonicaliseExistingPrefix(appDataRoot));
}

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

  constructor(props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.props = props;
    this.context = context;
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
    if (isDesktop()) return desktopHome();
    const appDataRoot = (process.env.APP_DATA_ROOT ?? '').trim();
    if (appDataRoot.length === 0) return desktopHome();
    const partnerId = this.context?.partner?._id;
    return partnerId
      ? path.join(appDataRoot, 'profiles', userId, 'files', partnerId.toString(), 'home')
      : path.join(appDataRoot, 'profiles', userId, 'home');
  }

  /**
   * The roots this caller may reach. A workspace root that resolves inside
   * APP_DATA_ROOT is left out — the CDN publishes that tree anonymously — so
   * nothing is read from or written to it.
   */
  private scopeRoots(userId: string): string[] {
    const roots = [this.homeRoot(userId)];
    const workspaceRoot = resolveWorkspaceRoot(userId).path;
    if (isUnderAppDataRoot(workspaceRoot)) {
      logger.warn(
        `ReactoryWorkspaceService: the workspace root ${workspaceRoot} is inside APP_DATA_ROOT, which the CDN serves anonymously. It is not used.`,
      );
    } else {
      roots.push(workspaceRoot);
    }
    return roots;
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
}

export default ReactoryWorkspaceService;
