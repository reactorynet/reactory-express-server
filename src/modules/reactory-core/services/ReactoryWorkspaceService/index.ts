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
import { isSafeGitName } from './git/runner';
import { aggregateGit, workspaceGit } from './git/read';
import type { IGitBranchList, IGitInfo, WorkspaceGitReader } from './git/read';
import { workspaceGitWriter } from './git/write';
import type { IGitWriteResult, WorkspaceGitWriter } from './git/write';
import { USER_SECRET_SERVICE_ID, resolveGitToken } from './git/credentials';
import type { IGitSecretReader } from './git/credentials';
import { gitMutationLimiter } from './git/rateLimit';
import type { GitMutationLimiter } from './git/rateLimit';
import * as items from './workspaceItem';
import { assertWorkspaceGitEnabled, isWorkspaceGitEnabled } from './featureFlag';

export * from './workspaceFile';
export * from './pathScope';
export * from './workspaceContent';
export * from './workspaceItem';
export * from './git/read';
export * from './git/runner';
export * from './git/write';
export * from './git/credentials';
export * from './git/rateLimit';
export * from './featureFlag';

export const WORKSPACE_SERVICE_ID = 'core.ReactoryWorkspaceService@1.0.0';

/** The longest label a folder entry may be given (a tree label, not a path). */
export const MAX_FOLDER_NAME_LENGTH = 200;

/** True when the text holds a character a tree label must not carry. */
const hasControlCharacter = (value: string): boolean => {
  for (let position = 0; position < value.length; position += 1) {
    const code = value.charCodeAt(position);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** The audit service, as this service needs it. */
const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';

export interface IWorkspaceAuditService {
  logAuditEvent(params: Record<string, any>): Promise<unknown>;
}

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

/* ------------------------------------------------------------- git writes */

/**
 * What a git mutation answers with: what happened, and the repository as the
 * operation left it. `git` is the same reading a folder carries, re-read after
 * the command ran — a push answer that showed yesterday's ahead/behind count
 * would be worse than no answer.
 */
export interface IGitOperationView {
  __typename: 'ReactoryGitOperationSuccess';
  ok: boolean;
  message: string | null;
  git: IGitInfo | null;
}

/** `credentialRef` is a *wallet key*, never a token: a token is not an argument. */
export interface IGitPullInput {
  remote?: string | null;
  branch?: string | null;
  rebase?: boolean | null;
  credentialRef?: string | null;
}

export interface IGitPushInput {
  remote?: string | null;
  branch?: string | null;
  setUpstream?: boolean | null;
  credentialRef?: string | null;
}

export interface IGitCreateBranchInput {
  name: string;
  checkout?: boolean | null;
  startPoint?: string | null;
}

export interface IGitDeleteBranchInput {
  name: string;
  remote?: string | null;
  deleteRemote?: boolean | null;
  force?: boolean | null;
  credentialRef?: string | null;
}

/** What the audit record of one git mutation carries. Never a token, never a URL. */
interface IGitAuditEntry {
  subcommand: 'pull' | 'push' | 'branch-create' | 'checkout' | 'branch-delete';
  userId: string;
  partner: string | null;
  workspace: string;
  folder: string;
  args: Record<string, unknown>;
  credential: boolean;
  outcome: 'success' | 'refused';
  code: string | null;
  durationMs: number;
}

/**
 * A name as an audit record may carry it: a value that is not a git name (a URL,
 * a token someone pasted into the wrong argument) is recorded as `<rejected>`
 * and never verbatim — an audit log is not a place a credential may land.
 */
const auditName = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return isSafeGitName(trimmed) ? trimmed : '<rejected>';
};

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
  /** The git writer. Shared by default so that its per-repository mutex is one mutex. */
  private readonly gitWriter: WorkspaceGitWriter;
  /** How often one user may ask for a git mutation. */
  private readonly gitLimiter: GitMutationLimiter;

  constructor(
    props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext,
    gitReader: WorkspaceGitReader = workspaceGit,
    gitWriter: WorkspaceGitWriter = workspaceGitWriter,
    gitLimiter: GitMutationLimiter = gitMutationLimiter,
  ) {
    this.props = props;
    this.context = context;
    this.gitReader = gitReader;
    this.gitWriter = gitWriter;
    this.gitLimiter = gitLimiter;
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
    // WP-11 — with the flag off a workspace still reads (the explorer shows its
    // folders), but nothing is asked of git and every folder reports no
    // repository, so no badge is drawn and no git action is offered.
    if (!isWorkspaceGitEnabled(this.context)) return { ...view, git: null };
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
    assertWorkspaceGitEnabled(this.context);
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
    assertWorkspaceGitEnabled(this.context);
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

  /* -------------------------------------------------------- git mutations */

  /**
   * Fetch and fast-forward (or rebase) the current branch of a repository the
   * workspace lists, then report the repository as the operation left it.
   *
   * Every mutation below is confined the same way a git read is: the workspace
   * file, the folder named against it, and the repository root all have to be
   * inside a folder the workspace lists *and* inside a root this user may reach.
   * Nothing here takes a path, a URL or a token from the client: the credential
   * is a wallet key, resolved server-side.
   */
  async gitPull(workspace: string, folder: string, input: IGitPullInput = {}): Promise<IGitOperationView> {
    return this.gitMutation(
      'pull',
      {
        workspace,
        folder,
        args: {
          remote: auditName(input.remote),
          branch: auditName(input.branch),
          rebase: input.rebase === true,
        },
        credentialRef: input.credentialRef,
      },
      (root, token, within) =>
        this.gitWriter.pull(root, {
          remote: input.remote,
          branch: input.branch,
          rebase: input.rebase,
          token,
          within,
        }),
    );
  }

  /** Push the current (or the named) branch, with `-u` when asked. */
  async gitPush(workspace: string, folder: string, input: IGitPushInput = {}): Promise<IGitOperationView> {
    return this.gitMutation(
      'push',
      {
        workspace,
        folder,
        args: {
          remote: auditName(input.remote),
          branch: auditName(input.branch),
          setUpstream: input.setUpstream === true,
        },
        credentialRef: input.credentialRef,
      },
      (root, token, within) =>
        this.gitWriter.push(root, {
          remote: input.remote,
          branch: input.branch,
          setUpstream: input.setUpstream,
          token,
          within,
        }),
    );
  }

  /** Create a branch — checked out too when `checkout` is set — from `startPoint`. */
  async gitCreateBranch(
    workspace: string,
    folder: string,
    input: IGitCreateBranchInput,
  ): Promise<IGitOperationView> {
    return this.gitMutation(
      'branch-create',
      {
        workspace,
        folder,
        args: {
          name: auditName(input?.name),
          checkout: input?.checkout === true,
          startPoint: auditName(input?.startPoint),
        },
      },
      (root, _token, within) =>
        this.gitWriter.createBranch(root, {
          name: input?.name,
          checkout: input?.checkout,
          startPoint: input?.startPoint,
          within,
        }),
    );
  }

  /** Switch to an existing branch. */
  async gitCheckout(workspace: string, folder: string, name: string): Promise<IGitOperationView> {
    return this.gitMutation(
      'checkout',
      { workspace, folder, args: { name: auditName(name) } },
      (root, _token, within) => this.gitWriter.checkout(root, name, { within }),
    );
  }

  /** Delete a branch locally, and on the remote when `deleteRemote` is set. */
  async gitDeleteBranch(
    workspace: string,
    folder: string,
    input: IGitDeleteBranchInput,
  ): Promise<IGitOperationView> {
    return this.gitMutation(
      'branch-delete',
      {
        workspace,
        folder,
        args: {
          name: auditName(input?.name),
          remote: auditName(input?.remote),
          deleteRemote: input?.deleteRemote === true,
          force: input?.force === true,
        },
        credentialRef: input?.credentialRef,
      },
      (root, token, within) =>
        this.gitWriter.deleteBranch(root, {
          name: input?.name,
          remote: input?.remote,
          deleteRemote: input?.deleteRemote,
          force: input?.force,
          token,
          within,
        }),
    );
  }

  /**
   * The one path every git mutation takes: rate limit, confine, resolve the
   * credential, run, re-read the repository, audit.
   *
   * The audit record is written in a `finally` — a refused mutation is the one a
   * security review most wants to see. It carries names, flags, an outcome, a
   * code and a duration: no token, no remote address, and a `credential: true`
   * rather than the wallet key, because a wallet key is user-chosen and a user
   * may have used something token-shaped as one.
   */
  private async gitMutation(
    subcommand: IGitAuditEntry['subcommand'],
    request: {
      workspace: string;
      folder: string;
      args: Record<string, unknown>;
      credentialRef?: string | null;
    },
    run: (root: string, token: string | null, listed: string[]) => Promise<IGitWriteResult>,
  ): Promise<IGitOperationView> {
    const userId = this.userId();
    const started = Date.now();
    const partner = this.context?.partner?._id?.toString?.() ?? null;
    let outcome: IGitAuditEntry['outcome'] = 'refused';
    let code: string | null = null;

    try {
      // WP-11: the flag is checked before anything else, so a tenant with the
      // feature off answers FEATURE_DISABLED — audited as such — without
      // spending the caller's rate-limit budget and without spawning a process.
      assertWorkspaceGitEnabled(this.context);
      this.gitLimiter.check(userId);

      const roots = this.scopeRoots(userId);
      const filePath = this.workspaceFile(request.workspace, userId, roots);
      const listed = this.listedFolders(filePath, roots);
      const directory = this.workspaceDirectory(filePath, request.folder, roots);

      // A mutation must not act on a cached reading of the repository: the folder
      // may have been initialised a moment ago, or just been changed by git.
      this.gitReader.clear();
      const reported = await this.gitReader.repositoryRoot(directory);
      if (!reported) {
        throw new WorkspaceError(
          'NOT_A_GIT_REPO',
          `${request.folder} is not inside a git repository`,
          directory,
        );
      }

      // The root git reported is an ancestor of the folder, so it is confined in
      // its own right: inside a folder this workspace lists (and therefore
      // inside a root this caller may reach), or no mutation happens at all.
      const root = this.confineRepositoryRoot(reported, listed, request.folder);

      const token = await resolveGitToken(userId, request.credentialRef, this.secretReader());
      const result = await run(root, token, listed);

      // The client gets the repository as the operation left it, not as it was
      // when the explorer last looked. A reading that fails here does not turn a
      // push that happened into an error: `git` is null and the message stands.
      this.gitReader.clear();
      let git: IGitInfo | null = null;
      try {
        git = await this.gitReader.info(root);
      } catch (error) {
        logger.warn(
          `ReactoryWorkspaceService: the git state of ${root} could not be re-read after a ${subcommand}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      outcome = 'success';
      return { __typename: 'ReactoryGitOperationSuccess', ok: true, message: result.message, git };
    } catch (error) {
      code = error instanceof WorkspaceError ? error.code : null;
      throw error;
    } finally {
      await this.auditGitMutation({
        subcommand,
        userId,
        partner,
        workspace: request.workspace,
        folder: request.folder,
        args: request.args,
        credential: typeof request.credentialRef === 'string' && request.credentialRef.trim().length > 0,
        outcome,
        code,
        durationMs: Date.now() - started,
      });
    }
  }

  /** The wallet service (WP-05), or null when this deployment does not register it. */
  private secretReader(): IGitSecretReader | null {
    try {
      if (typeof this.context?.getService !== 'function') return null;
      return (this.context.getService(USER_SECRET_SERVICE_ID) as unknown as IGitSecretReader) ?? null;
    } catch {
      return null;
    }
  }

  private auditService(): IWorkspaceAuditService | null {
    try {
      if (typeof this.context?.getService !== 'function') return null;
      return (this.context.getService(AUDIT_SERVICE_ID) as unknown as IWorkspaceAuditService) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Record one git mutation. A failure to audit is logged and does not undo the
   * operation that already happened — the gap is visible instead.
   */
  private async auditGitMutation(entry: IGitAuditEntry): Promise<void> {
    const audit = this.auditService();
    if (!audit || typeof audit.logAuditEvent !== 'function') return;

    try {
      await audit.logAuditEvent({
        action: `workspace.git.${entry.subcommand}`,
        source: WORKSPACE_SERVICE_ID,
        eventType: 'update',
        resourceType: 'ReactoryWorkspace',
        resourceId: entry.workspace,
        user: entry.userId,
        actorType: 'user',
        success: entry.outcome === 'success',
        errorMessage: entry.code ?? undefined,
        metadata: {
          partner: entry.partner,
          workspace: entry.workspace,
          folder: entry.folder,
          subcommand: entry.subcommand,
          args: entry.args,
          credential: entry.credential,
          outcome: entry.outcome,
          code: entry.code,
          durationMs: entry.durationMs,
        },
        moduleName: 'reactory-core',
        moduleVersion: '1.0.0',
      });
    } catch (error) {
      logger.warn(
        `ReactoryWorkspaceService: could not record a git ${entry.subcommand} in the audit log: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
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
  /**
   * The folders the workspace file lists that this caller may reach,
   * canonicalised — the only places a repository a mutation acts on may live.
   */
  private listedFolders(filePath: string, roots: string[]): string[] {
    const workspaceDir = path.dirname(filePath);
    const { entries } = parseWorkspaceFile(fs.readFileSync(filePath, 'utf8'));
    return entries
      .map((entry) => canonicaliseExistingPrefix(resolveFolderPath(workspaceDir, entry.path)))
      .filter((resolved) =>
        roots.some((root) => isInsideOrEqual(resolved, canonicaliseExistingPrefix(root))),
      );
  }

  /**
   * The repository root a git mutation acts on, confined.
   *
   * `git rev-parse --show-toplevel` answers with an ANCESTOR of the folder it is
   * asked about (Q1: a listed folder may be a plain directory that holds
   * repositories), so the folder being inside the workspace says nothing about
   * the repository. The root has to be inside a folder this workspace lists —
   * and those folders were already required to be inside a root this caller may
   * reach — or the mutation is refused before any write is attempted.
   *
   * Without this, a workspace listing a plain folder under the user's home would
   * act on whatever repository holds it. On this platform that is
   * `APP_DATA_ROOT`, which is a git repository and holds the hosted per-user
   * home — a shared repository the caller may not otherwise touch.
   */
  private confineRepositoryRoot(root: string, listed: string[], folder: string): string {
    const canonicalRoot = canonicaliseExistingPrefix(root);
    const inside = listed.some((listedFolder) => isInsideOrEqual(canonicalRoot, listedFolder));
    if (!inside) {
      throw new WorkspaceError(
        'NOT_A_GIT_REPO',
        `${folder} is not inside a repository of its own`,
        `git reported the repository root ${canonicalRoot}, which is not inside a folder ` +
          `this workspace lists`,
      );
    }
    return canonicalRoot;
  }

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
    assertWorkspaceGitEnabled(this.context);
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
   * The label a folder entry is stored under.
   *
   * A label is not a path: whitespace around it is trimmed, and a separator, a
   * control character or a label longer than `MAX_FOLDER_NAME_LENGTH` is
   * refused (`INVALID_PATH`) because it would either mislead the tree or break
   * the file. A blank label means "no alias": the entry is written without a
   * `name` and falls back to the folder's own basename, which is what
   * `addFolder` does when it is given no name.
   */
  private folderLabel(name?: string | null): string {
    const label = typeof name === 'string' ? name.trim() : '';
    if (label.length === 0) return '';
    if (/[\\/]/.test(label)) {
      throw new WorkspaceError('INVALID_PATH', `A folder name may not contain a path separator: ${label}`);
    }
    if (hasControlCharacter(label)) {
      throw new WorkspaceError('INVALID_PATH', `A folder name may not contain a control character: ${label}`);
    }
    if (label.length > MAX_FOLDER_NAME_LENGTH) {
      throw new WorkspaceError(
        'INVALID_PATH',
        `A folder name may not be longer than ${MAX_FOLDER_NAME_LENGTH} characters`,
      );
    }
    return label;
  }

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
    assertWorkspaceGitEnabled(this.context);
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
    assertWorkspaceGitEnabled(this.context);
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
   * Change the label of a folder the workspace already lists — the `name` on
   * its `folders` entry, and nothing else.
   *
   * This is the label only: nothing on disk is renamed, and the entry keeps its
   * `path` and its place in the list. That is the point of it — removing the
   * folder and adding it again would append it to the end. Only the `folders`
   * array is rewritten (D3), so comments, `settings`, `extensions`, key order
   * and line endings survive.
   *
   * `folderPath` is matched exactly as `removeFolder` matches it, so either the
   * absolute path the read model returns or the path string the file stores
   * works. A blank `name` clears the alias: the entry is written without one
   * and the view reports the folder's own basename, the same label `addFolder`
   * stores when it is given no name. A name equal to the basename is allowed —
   * it is simply redundant.
   */
  renameFolder(workspace: string, folderPath: string, name?: string | null): IWorkspaceView {
    assertWorkspaceGitEnabled(this.context);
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

    const label = this.folderLabel(name);
    const next: IWorkspaceFolderEntry[] = entries.map((entry, position) => {
      if (position !== index) return entry;
      // `{ ...entry }` keeps every other key the file has, in file order.
      const renamed: IWorkspaceFolderEntry = { ...entry };
      if (label.length > 0) renamed.name = label;
      else delete renamed.name;
      return renamed;
    });

    const content = updateWorkspaceFolders(text, next);
    writeWorkspaceFile(filePath, content);
    return this.viewOf(filePath, content, roots);
  }

  /**
   * Remove a folder from a workspace (decision D5).
   *
   * This is metadata only: the entry leaves the `folders` array and nothing on
   * disk is deleted. The folder is matched by its resolved path, so either the
   * absolute path from the read model or the string the file stores works.
   */
  removeFolder(workspace: string, folderPath: string): IWorkspaceView {
    assertWorkspaceGitEnabled(this.context);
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
    assertWorkspaceGitEnabled(this.context);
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
