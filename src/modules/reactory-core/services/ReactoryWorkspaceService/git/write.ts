/**
 * The operations that change a repository: pull, push, create a branch, check
 * one out, delete one — locally and, when asked, on a remote too (WP-07).
 *
 * Every process this module starts goes through `runGitWrite` in `runner.ts`:
 * `execFile('git', argv)` with no shell, an allow-listed subcommand, an
 * allow-listed flag set, and every name checked against git's own ref-name
 * rules before anything is spawned. This module adds the three things a
 * mutation needs on top of that:
 *
 * - **one operation per repository at a time** — an in-process mutex keyed by
 *   the real path of the repository root, and a check for the signs of a git
 *   operation already in flight (`index.lock`, `MERGE_HEAD`, a rebase directory).
 *   A second caller is refused with `OPERATION_IN_PROGRESS` instead of racing
 *   git for its locks; a conflicted repository is refused with `CONFLICT`.
 * - **a credential** — never in argv. `credentials.ts` turns the wallet entry
 *   the caller named into a `GIT_ASKPASS` shim that exists for the length of
 *   this one command and is deleted in a `finally`, and the token is scrubbed
 *   from anything git prints before it becomes a message.
 * - **a code** — git's stderr is classified into the codes the client acts on
 *   (`AUTH_FAILED`, `NON_FAST_FORWARD`, `DIRTY_WORKING_TREE`, `BRANCH_EXISTS`, …)
 *   rather than handed to the client as English.
 *
 * Git's refusal is the authority on what it will not do: a pull that would
 * overwrite local changes is refused by git, and this module reports that
 * refusal as `DIRTY_WORKING_TREE` — it does not decide on git's behalf which
 * local changes matter.
 *
 * No SSH on a hosted server. Decision D2: a key stored in a profile folder is
 * publicly served by the CDN, so this server holds none. A remote that needs ssh
 * cannot be used there: the runner allows three transports
 * (`GIT_ALLOW_PROTOCOL=file:https:http`) and pins `GIT_SSH_COMMAND`
 * non-interactive, so git refuses the transport before ssh is started, and that
 * refusal is reported as `REMOTE_TRANSPORT_UNSUPPORTED` (measured, see
 * `SSH_NOT_SUPPORTED_MESSAGE`). A desktop install (`IS_DESKTOP_INSTALL=true`)
 * runs on the user's own machine as the user, so ssh is their own credential and
 * is allowed there — see `transport.ts`.
 */
import fs from 'fs';
import path from 'path';
import { canonicaliseExistingPrefix, isInsideOrEqual } from '../pathScope';
import { WorkspaceError } from '../workspaceFile';
import type { WorkspaceErrorCode } from '../workspaceFile';
import {
  GitArgumentError,
  GitCommandError,
  isSafeGitName,
  runGit,
  runGitWrite,
  type GitRunner,
  type GitWriteRunner,
} from './runner';
import { scrubToken, truncateGitOutput, withGitAskPass } from './credentials';
import {
  SSH_NOT_SUPPORTED_MESSAGE,
  TRANSPORT_NOT_ALLOWED_MESSAGE,
} from './transport';

// Both messages are part of what this module answers with, so they are exported
// from here as well as from `transport.ts` — where they live beside the policy
// that decides which of them can be reached.
export { SSH_NOT_SUPPORTED_MESSAGE, TRANSPORT_NOT_ALLOWED_MESSAGE };

/** What a mutation reports back: `git` is filled in by the service, which re-reads it. */
export interface IGitWriteResult {
  ok: true;
  message: string;
  repositoryRoot: string;
  /** The branch HEAD is on after the operation, or null when HEAD is detached. */
  branch: string | null;
}

interface ICommonOptions {
  /** The token for this one git child. Never logged, never in argv. */
  token?: string | null;
  /**
   * The folders the repository root must sit inside — the folders the workspace
   * lists, as the service resolved and confined them.
   *
   * `git rev-parse --show-toplevel` answers with an ANCESTOR of the folder it
   * was asked about, so a folder that is not itself a repository root would
   * otherwise reach whatever repository holds it — a parent checkout the caller
   * was never given. The service checks this before it calls us; the writer
   * checks it again here, because this is where the root is actually computed
   * and a check that only one layer makes is a check one refactor can lose.
   */
  within?: string[] | null;
}

export interface IGitPullOptions extends ICommonOptions {
  remote?: string | null;
  branch?: string | null;
  /** `--rebase` instead of `--ff-only`. */
  rebase?: boolean | null;
}

export interface IGitPushOptions extends ICommonOptions {
  remote?: string | null;
  branch?: string | null;
  /** `-u`: record the upstream the first time a branch is pushed. */
  setUpstream?: boolean | null;
}

export interface IGitCreateBranchOptions extends ICommonOptions {
  name: string;
  /** Check the new branch out as well (`git checkout -b`). */
  checkout?: boolean | null;
  startPoint?: string | null;
}

export interface IGitDeleteBranchOptions extends ICommonOptions {
  name: string;
  /** The remote to delete on, when `deleteRemote` is set. Defaults to `origin`. */
  remote?: string | null;
  deleteRemote?: boolean | null;
  /** `-D` instead of `-d`: delete a branch git would refuse to delete as unmerged. */
  force?: boolean | null;
}

export interface WorkspaceGitWriterOptions {
  /** The read runner — this module only asks it `rev-parse` / `symbolic-ref`. */
  run?: GitRunner;
  runWrite?: GitWriteRunner;
}

/** The remote a network operation uses when the caller names none. */
export const DEFAULT_REMOTE = 'origin';

/* ------------------------------------------------------------------- names */

/** How much of a rejected name is echoed back — enough to recognise it, not a payload. */
const shown = (value: unknown): string => {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return text.length <= 80 ? text : `${text.slice(0, 80)}…`;
};

const NAME_RULE =
  'A name must start with a letter or digit and contain only letters, digits, ".", "_", "/" or "-": no leading "-", no "..", no "@{", no ":(".';

/**
 * A branch, remote or start-point name that is fit to put on a git command line,
 * or `INVALID_BRANCH_NAME`. This is the same test the runner applies; it is
 * applied here first so a caller learns which of its arguments was refused,
 * and so nothing is spawned at all.
 */
function assertName(value: unknown, label: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length === 0) {
    throw new WorkspaceError('INVALID_BRANCH_NAME', `A ${label} is required`);
  }
  if (!isSafeGitName(name)) {
    throw new WorkspaceError('INVALID_BRANCH_NAME', `"${shown(name)}" is not a valid ${label}`, NAME_RULE);
  }
  return name;
}

/** A remote name, or null when none was given and the operation does not need one. */
function remoteName(value: unknown, required: boolean): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw.length === 0) return required ? DEFAULT_REMOTE : null;
  return assertName(raw, 'remote name');
}

/* ------------------------------------------------------------------ errors */

/**
 * A refusal that is not really git failing but the repository lacking the one
 * thing git cannot invent for a commit it has to create (a rebase replay): an
 * author identity. The child has no identity from the host — `GIT_CONFIG_GLOBAL`
 * is pointed at /dev/null — so this is a `user.name` / `user.email` away from
 * working, and the message says so instead of leaving the user with "git
 * refused the command".
 */
export const IDENTITY_MISSING_MESSAGE =
  'git has no author identity for this repository — set user.name and user.email in its git config, then try again';

/**
 * git's stderr, classified. The order matters: a URL git could not reach for a
 * `401` is an authentication failure, not an unreachable host, so the auth
 * patterns are tested before the transport ones.
 */
const GIT_FAILURES: Array<{ code: WorkspaceErrorCode; pattern: RegExp; message?: string }> = [
  {
    code: 'OPERATION_IN_PROGRESS',
    pattern: /unable to create '[^']*\.lock': file exists|index\.lock'?: file exists/i,
  },
  { code: 'NOT_A_GIT_REPO', pattern: /not a git repository/i },
  {
    code: 'DIRTY_WORKING_TREE',
    pattern:
      /local changes to the following files would be overwritten|would be overwritten by (merge|checkout|rebase|pull)|please commit your changes or stash them|untracked working tree files would be overwritten|cannot (pull|merge|checkout) with (local changes|rebase)/i,
  },
  {
    code: 'NON_FAST_FORWARD',
    pattern:
      /\[rejected\][^\n]*(non-fast-forward|fetch first)|updates were rejected because|tip of your current branch is behind|\(non-fast-forward\)|not possible to fast-forward/i,
  },
  { code: 'BRANCH_CHECKED_OUT', pattern: /cannot delete branch '[^']*' (checked out|used by worktree)|checked out at/i },
  { code: 'BRANCH_NOT_MERGED', pattern: /is not fully merged|not fully merged/i },
  {
    code: 'BRANCH_EXISTS',
    pattern: /a branch named '[^']*' already exists|branch named '[^']*' already exists/i,
  },
  {
    code: 'BRANCH_NOT_FOUND',
    pattern:
      /remote ref does not exist|couldn't find remote ref|pathspec '[^']*' did not match any|unknown revision or path|not a valid object name|invalid reference|no such remote ref|\[rejected\][^\n]*\(stale info\)|unable to delete '[^']*'/i,
  },
  {
    // WP-11: git's own refusal of an ssh remote on a hosted server, where the
    // server holds no ssh key (D2). The connection is never attempted: git stops
    // at the transport layer, before ssh is started, for both `git@host:path`
    // and `ssh://host/path` (measured). Kept ahead of the generic transport
    // pattern below, so an ssh remote reads as "this deployment does not allow
    // ssh" and not as a dead host or a refused credential.
    //
    // A desktop install allows ssh (`transport.ts`), so this pattern is only
    // reached there if git itself still refuses the transport.
    code: 'REMOTE_TRANSPORT_UNSUPPORTED',
    pattern: /transport 'ssh' not allowed/i,
    message: SSH_NOT_SUPPORTED_MESSAGE,
  },
  {
    code: 'REMOTE_UNREACHABLE',
    pattern: /transport '[^']*' not allowed/i,
    message: TRANSPORT_NOT_ALLOWED_MESSAGE,
  },
  {
    code: 'AUTH_FAILED',
    pattern:
      /could not read username|could not read password|terminal prompts disabled|authentication failed|invalid username or password|support for password authentication|permission to [^\n]* denied|permission denied \(publickey|returned error: 40[13]|host key verification failed|the requested url returned error: 40[13]|remote: (invalid|permission|access denied)/i,
  },
  { code: 'NO_UPSTREAM', pattern: /has no upstream branch|does not have an upstream branch|no upstream branch/i },
  {
    code: 'CONFLICT',
    pattern: /automatic merge failed|fix conflicts|resolve all conflicts manually|could not apply|conflict \(content\)/i,
  },
  {
    code: 'REMOTE_UNREACHABLE',
    pattern:
      /could not resolve host|unable to access|could not read from remote repository|does not appear to be a git repository|repository [^\n]* not found|connection refused|network is unreachable|connection timed out|operation timed out|failed to connect|no such file or directory|ssl certificate|tls handshake/i,
  },
  {
    // The child runs with GIT_CONFIG_GLOBAL=/dev/null, so it takes no identity
    // from the host's gitconfig; a rebase (pull --rebase) that has to replay a
    // commit needs one in the repository's own config, and git says "Author
    // identity unknown". The default wording for GIT_UNAVAILABLE would send the
    // user looking for a missing git, so this one says what to set instead.
    code: 'GIT_UNAVAILABLE',
    pattern: /author identity unknown|committer identity unknown|empty ident name|unable to auto-detect email address/i,
    message: IDENTITY_MISSING_MESSAGE,
  },
  { code: 'OPERATION_IN_PROGRESS', pattern: /another git process seems to be running/i },
];

/**
 * What a refusal git made in a way this module does not recognise is reported
 * as. `GIT_UNAVAILABLE` is the code WP-04 gives "git could not read this
 * repository", so it is the right code — but its other cause is a missing git
 * binary, and this message must never send anyone looking for one.
 */
export const UNCLASSIFIED_FAILURE_MESSAGE = 'git refused the command';


/** One sentence a person can act on, per code. */
const FAILURE_MESSAGES: Partial<Record<WorkspaceErrorCode, string>> = {
  NOT_A_GIT_REPO: 'The folder is not inside a git repository',
  DIRTY_WORKING_TREE: 'The working tree has changes git will not overwrite — commit or stash them and try again',
  NON_FAST_FORWARD: 'The remote has commits this branch does not have — pull first',
  BRANCH_EXISTS: 'That branch already exists',
  BRANCH_NOT_FOUND: 'That branch does not exist',
  INVALID_BRANCH_NAME: 'That is not a valid branch name',
  CONFLICT: 'The repository is in a conflicted state — resolve it before continuing',
  OPERATION_IN_PROGRESS: 'Another git operation is running in this repository',
  AUTH_FAILED: 'The remote refused the credential, or needs one that has not been set',
  REMOTE_TRANSPORT_UNSUPPORTED: 'The remote needs a transport this deployment does not allow',
  REMOTE_UNREACHABLE: 'The remote could not be reached',
  GIT_UNAVAILABLE: 'git is not available on this host',
  BRANCH_CHECKED_OUT: 'That branch is checked out — switch to another branch before deleting it',
  BRANCH_NOT_MERGED: 'That branch is not fully merged — delete it with force to discard its commits',
  NO_UPSTREAM: 'This branch has no upstream branch yet — push it with setUpstream to publish it',
};

/**
 * Turn a failed git command into the code the client acts on. `token` is
 * scrubbed from everything git printed: a remote URL git echoes back can carry
 * the credential.
 */
export function gitFailureToError(error: unknown, token?: string | null): unknown {
  // A `WorkspaceError` and a `GitArgumentError` are not git refusing: one already
  // carries a code, the other is a bug in the argv this module built.
  if (error instanceof WorkspaceError || error instanceof GitArgumentError) return error;
  if (!(error instanceof GitCommandError)) return error;

  const stderr = scrubToken(error.stderr ?? '', token);
  const matched = GIT_FAILURES.find((failure) => failure.pattern.test(stderr));
  // An unclassified refusal stays under GIT_UNAVAILABLE (it is the code WP-04
  // already gives a repository git cannot handle) but it must NOT be worded as
  // "git is not installed on this host": that sends an operator looking for a
  // missing binary. The message says what happened and the scrubbed stderr is
  // in `details`.
  const code: WorkspaceErrorCode = matched ? matched.code : 'GIT_UNAVAILABLE';
  const message = matched
    ? (matched.message ?? FAILURE_MESSAGES[matched.code] ?? UNCLASSIFIED_FAILURE_MESSAGE)
    : UNCLASSIFIED_FAILURE_MESSAGE;
  return new WorkspaceError(code, message, truncateGitOutput(stderr || error.message, 1500));
}

/* ------------------------------------------------------------------ writer */

export class WorkspaceGitWriter {
  private readonly run: GitRunner;
  private readonly runWrite: GitWriteRunner;
  /**
   * The real paths of the repositories a mutation is running in. A set, not a
   * queue: a second caller is told the repository is busy rather than being made
   * to wait behind an operation that may take as long as a push does.
   */
  private readonly busy = new Set<string>();

  constructor(options: WorkspaceGitWriterOptions = {}) {
    this.run = options.run ?? runGit;
    this.runWrite = options.runWrite ?? runGitWrite;
  }

  /** True while a mutation is running in `repoPath` (or in the repository holding it). */
  isBusy(repoPath: string): boolean {
    return this.busy.has(this.keyOf(repoPath));
  }

  /* ------------------------------------------------------------ operations */

  /**
   * Fetch, then fast-forward (or rebase) the current branch.
   *
   * `--ff-only` is what makes this safe to offer without a merge editor: if the
   * branch has diverged, git refuses and this reports `NON_FAST_FORWARD`; if
   * local changes are in the way, git refuses and this reports
   * `DIRTY_WORKING_TREE`.
   */
  async pull(repoPath: string, options: IGitPullOptions = {}): Promise<IGitWriteResult> {
    const branch = options.branch ? assertName(options.branch, 'branch name') : null;
    const remote = remoteName(options.remote, branch !== null);
    const rebase = options.rebase === true;

    return this.mutate(repoPath, async (root) => {
      this.assertIdle(root);
      return withGitAskPass(options.token, async (env) => {
        await this.exec(root, ['fetch', ...(remote ? [remote] : [])], env, options.token);
        await this.exec(
          root,
          [
            'pull',
            rebase ? '--rebase' : '--ff-only',
            ...(remote ? [remote] : []),
            ...(branch ? [branch] : []),
          ],
          env,
          options.token,
        );
        return this.result(root, rebase ? 'Rebased on the remote branch.' : 'Fast-forwarded from the remote.');
      });
    }, options.within);
  }

  /**
   * Push the current branch — or `branch` when one is named — to `remote`.
   *
   * `--no-verify` is passed, and the hooks path is pointed away from `.git/hooks`
   * by the runner, so a pre-push hook in a repository the user opened cannot run
   * here. A push that would overwrite a commit the remote has is refused by git
   * and reported as `NON_FAST_FORWARD`; this never forces.
   */
  async push(repoPath: string, options: IGitPushOptions = {}): Promise<IGitWriteResult> {
    const branch = options.branch ? assertName(options.branch, 'branch name') : null;
    const setUpstream = options.setUpstream === true;
    const remote = remoteName(options.remote, setUpstream || branch !== null);

    return this.mutate(repoPath, async (root) => {
      this.assertIdle(root);
      return withGitAskPass(options.token, async (env) => {
        // `-u` needs to know what to publish: with no branch named, `HEAD` names
        // the current branch, and git sets its upstream to the same-named branch
        // on the remote.
        const target = branch ?? (setUpstream ? 'HEAD' : null);
        const args = [
          'push',
          '--no-verify',
          ...(setUpstream ? ['-u'] : []),
          ...(remote ? [remote] : []),
          ...(target ? [target] : []),
        ];
        await this.exec(root, args, env, options.token);
        return this.result(
          root,
          setUpstream ? 'Pushed and set the upstream branch.' : 'Pushed to the remote.',
        );
      });
    }, options.within);
  }

  /** Create a branch, optionally checking it out and/or from a start point. */
  async createBranch(repoPath: string, options: IGitCreateBranchOptions): Promise<IGitWriteResult> {
    const name = assertName(options.name, 'branch name');
    const startPoint = options.startPoint ? assertName(options.startPoint, 'start point') : null;
    const checkout = options.checkout === true;

    return this.mutate(repoPath, async (root) => {
      this.assertIdle(root);
      return withGitAskPass(options.token, async (env) => {
        const args = checkout
          ? ['checkout', '-b', name, ...(startPoint ? [startPoint] : [])]
          : ['branch', name, ...(startPoint ? [startPoint] : [])];
        await this.exec(root, args, env, options.token);
        return this.result(
          root,
          checkout ? `Created and checked out "${name}".` : `Created the branch "${name}".`,
        );
      });
    }, options.within);
  }

  /** Switch to an existing branch. */
  async checkout(repoPath: string, name: string, options: ICommonOptions = {}): Promise<IGitWriteResult> {
    const branch = assertName(name, 'branch name');

    return this.mutate(repoPath, async (root) => {
      this.assertIdle(root);
      return withGitAskPass(options.token, async (env) => {
        await this.exec(root, ['checkout', branch], env, options.token);
        return this.result(root, `Checked out "${branch}".`);
      });
    }, options.within);
  }

  /**
   * Delete a branch — the local one, and with `deleteRemote` the remote one too.
   *
   * `-d` is the default, so git refuses to delete a branch whose commits are not
   * merged anywhere (`BRANCH_NOT_MERGED`); `force` asks for `-D`. The branch a
   * checkout has checked out is refused with `BRANCH_CHECKED_OUT` before a
   * process starts.
   *
   * The remote delete runs first and its failure stops the operation: a branch
   * the remote does not have is `BRANCH_NOT_FOUND` and leaves both sides as they
   * were.
   */
  async deleteBranch(repoPath: string, options: IGitDeleteBranchOptions): Promise<IGitWriteResult> {
    const name = assertName(options.name, 'branch name');
    const deleteRemote = options.deleteRemote === true;
    const remote = remoteName(options.remote, deleteRemote);

    return this.mutate(repoPath, async (root) => {
      this.assertIdle(root);

      // `git branch -d` on the checked-out branch is a refusal with a long message
      // that depends on the git version; refusing here is clearer and spawns nothing.
      const current = await this.currentBranch(root);
      if (current !== null && current === name) {
        throw new WorkspaceError(
          'BRANCH_CHECKED_OUT',
          `"${shown(name)}" is the branch you are on — switch to another branch before deleting it`,
          root,
        );
      }

      return withGitAskPass(options.token, async (env) => {
        if (deleteRemote && remote) {
          await this.exec(root, ['push', '--no-verify', remote, '--delete', name], env, options.token);
        }
        await this.exec(root, ['branch', options.force === true ? '-D' : '-d', name], env, options.token);
        return this.result(
          root,
          deleteRemote ? `Deleted "${name}" locally and on ${remote}.` : `Deleted the branch "${name}".`,
        );
      });
    }, options.within);
  }

  /* -------------------------------------------------------------- pipeline */

  /**
   * Run one mutation in `repoPath` with the repository to itself.
   *
   * The lock is taken synchronously, before anything is awaited, so two calls
   * made in the same tick cannot both get in. It is keyed by the real path of
   * the directory the caller named; when that directory is a subdirectory of the
   * repository, the repository root is locked as well, so two folders of one
   * repository cannot race each other.
   */
  private async mutate<T>(
    repoPath: string,
    run: (root: string) => Promise<T>,
    within?: string[] | null,
  ): Promise<T> {
    const requested = this.absolute(repoPath);
    const key = this.keyOf(requested);
    if (this.busy.has(key)) throw this.busyError(requested);

    this.busy.add(key);
    try {
      // The root is an ancestor of `requested` by construction, so it is
      // confined in its own right before it is used for anything.
      const root = this.confinedRoot(await this.repositoryRoot(requested), within, requested);
      const rootKey = this.keyOf(root);
      if (rootKey === key) return await run(root);

      if (this.busy.has(rootKey)) throw this.busyError(root);
      this.busy.add(rootKey);
      try {
        return await run(root);
      } finally {
        this.busy.delete(rootKey);
      }
    } finally {
      this.busy.delete(key);
    }
  }

  /**
   * The repository root a mutation will act on, once it has been shown to sit
   * inside a folder the caller was given.
   *
   * `git rev-parse --show-toplevel` returns an ANCESTOR of the folder it is
   * asked about (Q1: a workspace folder may be a plain directory with
   * repositories in it), so the root can be outside the folder — outside the
   * workspace, outside the caller's roots, in a repository the caller has no
   * business writing to. This deployment has one: `APP_DATA_ROOT` is a git
   * repository, and on a hosted install the per-user home root lives under it,
   * so a workspace listing a plain folder under the user's home would otherwise
   * push, check out and delete branches in the platform's own data tree.
   *
   * `within` is the list the caller confined the folder against; with none
   * given (a direct writer call) the root is taken as it is.
   */
  private confinedRoot(root: string, within: string[] | null | undefined, requested: string): string {
    if (!Array.isArray(within) || within.length === 0) return root;

    const canonicalRoot = canonicaliseExistingPrefix(root);
    const allowed = within.some((folder) =>
      isInsideOrEqual(canonicalRoot, canonicaliseExistingPrefix(folder)),
    );
    if (!allowed) {
      throw new WorkspaceError(
        'NOT_A_GIT_REPO',
        'The folder is not inside a repository of its own',
        `git reported ${canonicalRoot} as the repository root of ${requested}, which is not inside a folder this workspace lists`,
      );
    }
    return canonicalRoot;
  }

  private busyError(repoPath: string): WorkspaceError {
    return new WorkspaceError(
      'OPERATION_IN_PROGRESS',
      'Another git operation is already running in this repository — wait for it to finish',
      repoPath,
    );
  }

  /**
   * `GIT_UNAVAILABLE` when this host has no git; `NOT_A_GIT_REPO` when the path
   * is not inside a repository; otherwise the repository's root.
   */
  private async repositoryRoot(dir: string): Promise<string> {
    try {
      const out = await this.run(dir, ['rev-parse', '--show-toplevel']);
      const root = out.split('\n')[0].trim();
      if (root.length === 0) {
        throw new WorkspaceError('NOT_A_GIT_REPO', `${dir} is not inside a git repository`, dir);
      }
      return root;
    } catch (error) {
      if (error instanceof WorkspaceError || error instanceof GitArgumentError) throw error;
      if (error instanceof GitCommandError) {
        const stderr = scrubToken(error.stderr ?? '', null);
        const code: WorkspaceErrorCode = /not a git repository/i.test(stderr) ? 'NOT_A_GIT_REPO' : 'GIT_UNAVAILABLE';
        throw new WorkspaceError(
          code,
          code === 'NOT_A_GIT_REPO' ? 'The folder is not inside a git repository' : 'git could not read this repository',
          truncateGitOutput(stderr || error.message, 800),
        );
      }
      throw error;
    }
  }

  /** The branch HEAD is on, or null when it is detached (or the repository is empty). */
  private async currentBranch(root: string): Promise<string | null> {
    try {
      const out = await this.run(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
      return out.split('\n')[0].trim() || null;
    } catch (error) {
      // `symbolic-ref -q` exits 1 on a detached HEAD: that is an answer, not a failure.
      if (error instanceof WorkspaceError && error.code === 'GIT_UNAVAILABLE') throw error;
      if (error instanceof GitArgumentError) throw error;
      return null;
    }
  }

  /**
   * Refuse a repository git itself says is mid-operation. Fighting git for its
   * locks is how a workspace ends up with a corrupt index, so a repository with
   * `index.lock` or a rebase in progress is left alone; a merge or a cherry-pick
   * in progress is a conflict the user has to resolve.
   */
  private assertIdle(root: string): void {
    const gitDir = this.gitDir(root);
    if (!gitDir) return;
    const marker = (name: string): string => path.join(gitDir, name);
    const present = (name: string): boolean => {
      try {
        fs.statSync(marker(name));
        return true;
      } catch {
        return false;
      }
    };

    if (present('index.lock')) {
      throw new WorkspaceError(
        'OPERATION_IN_PROGRESS',
        'The repository is locked by another git process (index.lock)',
        marker('index.lock'),
      );
    }
    if (present('rebase-merge') || present('rebase-apply')) {
      throw new WorkspaceError(
        'OPERATION_IN_PROGRESS',
        'A rebase is in progress in this repository — finish or abort it first',
        gitDir,
      );
    }
    const conflicted = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].find(present);
    if (conflicted) {
      throw new WorkspaceError(
        'CONFLICT',
        'The repository has a conflict to resolve — commit or abort it first',
        marker(conflicted),
      );
    }
  }

  /**
   * `.git`, or the directory a `.git` file points at (a worktree or a submodule).
   *
   * The read is attempted FIRST and a stat only decides what a failed read
   * meant: `.git` is a directory (an ordinary clone), or there is nothing to
   * read. No operation on a path follows a check on that same path — the
   * check-then-use shape (CWE-367) that a name-based API invites.
   *
   * Not written as `openSync(dir, 'r')` + `fstatSync(fd)`: opening a directory
   * for reading is platform-dependent and fails on Windows, so on a Windows
   * desktop install this would return null for every ordinary clone and
   * `assertIdle` would silently stop refusing a locked or conflicted
   * repository. Reading first is behaviour-identical on every platform.
   */
  private gitDir(root: string): string | null {
    const dotGit = path.join(root, '.git');
    let content: string;
    try {
      content = fs.readFileSync(dotGit, 'utf8');
    } catch {
      // `.git` is a directory (an ordinary clone) or is not readable: there is
      // no gitfile to parse. A stat decides which, after the read has already
      // been attempted — never before it.
      try {
        return fs.statSync(dotGit).isDirectory() ? dotGit : null;
      } catch {
        return null;
      }
    }
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match) return null;
    const resolved = path.resolve(root, match[1].trim());
    return fs.existsSync(resolved) ? resolved : null;
  }

  private async exec(
    root: string,
    args: string[],
    env: Record<string, string>,
    token?: string | null,
  ): Promise<string> {
    try {
      return await this.runWrite(root, args, { env });
    } catch (error) {
      throw gitFailureToError(error, token);
    }
  }

  private async result(root: string, message: string): Promise<IGitWriteResult> {
    return { ok: true, message, repositoryRoot: root, branch: await this.currentBranch(root) };
  }

  private absolute(repoPath: string): string {
    if (typeof repoPath !== 'string' || repoPath.trim().length === 0) {
      throw new WorkspaceError('NOT_A_GIT_REPO', 'A repository path is required');
    }
    return path.resolve(repoPath);
  }

  private keyOf(target: string): string {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  }
}

/**
 * The writer the workspace service uses. One instance so that the mutex is one
 * mutex: two requests through two service instances still see one lock.
 */
export const workspaceGitWriter = new WorkspaceGitWriter();
