/**
 * What a workspace folder's git checkout says about itself: the branch it is
 * on, how far it is ahead or behind, whether it has changes, and where it came
 * from. Read-only — every process goes through `runner.ts`.
 *
 * Git state belongs to a **repository root**, not to a workspace folder (Q1).
 * `repositoryRoot()` asks git (`rev-parse --show-toplevel`) from the directory
 * it is given, so a folder that is a plain directory containing repositories
 * reports nothing itself and each child that is a repository reports its own
 * state when it is expanded.
 *
 * A remote address can carry a token (`https://ghp_…@github.com/org/repo`), so a
 * remote leaves this module as its credential-free web address (D2) and the raw
 * address only when it holds no userinfo at all.
 */
import { WorkspaceError } from '../workspaceFile';
import { GitArgumentError, GitCommandError, runGit, type GitRunner } from './runner';
import {
  remoteProtocol,
  sshAllowed,
  SSH_NOT_SUPPORTED_MESSAGE,
  TRANSPORT_NOT_ALLOWED_MESSAGE,
  type GitRemoteProtocol,
} from './transport';

export interface IGitRemote {
  name: string;
  /** A browsable https address, credentials stripped. Null for a remote with no web page. */
  webUrl: string | null;
  /** The address as configured — only when it carries no userinfo that could be a token. */
  url?: string | null;
  /**
   * The transport the address names — `https`, `http`, `ssh`, `git`, `file` (a
   * path on this host) or `other`. Read from the address itself, so it says
   * nothing about whether this deployment may *use* it: an ssh remote is
   * `protocol: ssh` on a hosted server too, where `sshAllowed` is false.
   */
  protocol: GitRemoteProtocol;
}

export interface IGitInfo {
  __typename: 'ReactoryWorkspaceGitInfo';
  /** The root git reported for the directory that was read, or the aggregate's null. */
  repositoryRoot: string | null;
  isGitRepo: boolean;
  branch: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
  /** The short sha of the commit HEAD points at, when there is one. */
  head: string | null;
  dirty: boolean;
  /** Tracked changes plus untracked entries, as `git status --porcelain` counts them. */
  changedCount: number;
  remotes: IGitRemote[];
  /**
   * True when this deployment may use an ssh remote: a desktop install
   * (`IS_DESKTOP_INSTALL=true`) runs on the user's own machine as the user, so
   * ssh is their own credential; a hosted server holds no ssh key (D2) and
   * falls back to https tokens.
   *
   * A deployment-level fact, not a property of this repository, so it is the
   * same on every reading — the client reads it beside `remotes[].protocol` to
   * decide whether Pull/Push can be offered for an ssh remote.
   */
  sshAllowed: boolean;
}

export interface IGitBranch {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  /** The remote the branch belongs to (`origin`), when it has one. */
  remote: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  /** ISO-8601 commit date of the branch tip. */
  lastCommitAt: string | null;
}

export interface IGitBranchList {
  __typename: 'ReactoryGitBranchList';
  current: string | null;
  local: IGitBranch[];
  remote: IGitBranch[];
}

/* ------------------------------------------------------------------ remotes */

/**
 * A browsable https address for a git remote, or null for a remote that has
 * none (a local path). A remote address can carry a token; it never gets out.
 *
 * The reactor module has the same parser for project repositories
 * (`services/projectMetrics/gitRepository.ts`), restated here rather than
 * imported: that module is a separate checkout, owns the project catalog and
 * not workspaces, and core must not grow a dependency on it. This copy is the
 * one a workspace remote is rendered from.
 */
export function remoteWebUrl(remote: string): string | null {
  const raw = remote.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
  let host: string;
  let repoPath: string;
  if (scp && !raw.includes('://')) {
    [, host, repoPath] = scp;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
    host = parsed.protocol.startsWith('http') ? parsed.host : parsed.hostname;
    repoPath = parsed.pathname;
  }
  const clean = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return host && clean ? `https://${host}/${clean}` : null;
}

/**
 * The remote address as it may be shown: only when it carries nothing that
 * could be a credential — no `user:password@`, no `token@`, no query string —
 * and is a URL rather than a path on this host.
 */
export function safeRemoteUrl(remote: string): string | null {
  const raw = remote.trim();
  if (raw.length === 0) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
      return raw;
    } catch {
      return null;
    }
  }
  // `host:path` without a login, or nothing usable (a local path is this
  // host's business, not the client's).
  if (raw.includes('@') || raw.startsWith('/') || raw.startsWith('.') || /^[a-z]:[\\/]/i.test(raw)) {
    return null;
  }
  return raw;
}

/** The page for a commit on a host that uses GitHub's, GitLab's or Bitbucket's address form. */
export function commitUrl(repoUrl: string | null | undefined, hash: string): string | null {
  const web = repoUrl ? remoteWebUrl(repoUrl) : null;
  if (!web) return null;
  const host = new URL(web).hostname;
  if (host.includes('gitlab')) return `${web}/-/commit/${hash}`;
  if (host.includes('bitbucket')) return `${web}/commits/${hash}`;
  return host.includes('github') ? `${web}/commit/${hash}` : null;
}

export function parseRemotes(output: string): IGitRemote[] {
  const urls = new Map<string, string>();
  output.split('\n').forEach((line) => {
    const match = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!match) return;
    const [, name, url, kind] = match;
    // The fetch line wins; a push URL that differs is the same remote's concern,
    // not a second entry in the list.
    if (!urls.has(name) || kind === 'fetch') urls.set(name, url);
  });
  return Array.from(urls.entries()).map(([name, url]) => {
    const safe = safeRemoteUrl(url);
    const protocol = remoteProtocol(url);
    return safe
      ? { name, webUrl: remoteWebUrl(url), url: safe, protocol }
      : { name, webUrl: remoteWebUrl(url), protocol };
  });
}

/* ------------------------------------------------------------------- status */

export interface IParsedStatus {
  branch: string | null;
  detached: boolean;
  ahead: number;
  behind: number;
  dirty: boolean;
  changedCount: number;
}

/**
 * Reads `git status --porcelain=v1 --branch`.
 *
 * ```text
 * ## main...origin/main [ahead 1, behind 2]
 *  M src/index.ts
 * ?? notes.md
 * ```
 * The header carries the branch (or `HEAD (no branch)` when HEAD is detached,
 * or `No commits yet on <branch>` on an empty repository); every other line is
 * one changed or untracked entry.
 */
export function parseStatus(output: string): IParsedStatus {
  let branch: string | null = null;
  let detached = false;
  let ahead = 0;
  let behind = 0;
  let changedCount = 0;
  let sawHeader = false;

  output.split('\n').forEach((raw) => {
    const line = raw.replace(/\r$/, '');
    if (line.length === 0) return;
    if (!sawHeader && line.startsWith('## ')) {
      sawHeader = true;
      let header = line.slice(3);
      if (header.startsWith('HEAD (no branch)')) {
        detached = true;
        return;
      }
      if (header.startsWith('No commits yet on ')) header = header.slice('No commits yet on '.length);
      const [name, ...tracking] = header.split('...');
      branch = name.trim() || null;
      const track = tracking.join('...');
      const aheadMatch = /ahead (\d+)/.exec(track);
      const behindMatch = /behind (\d+)/.exec(track);
      ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
      behind = behindMatch ? Number(behindMatch[1]) : 0;
      return;
    }
    changedCount += 1;
  });

  return { branch: detached ? null : branch, detached, ahead, behind, dirty: changedCount > 0, changedCount };
}

/* ----------------------------------------------------------------- branches */

/** `refs/heads/x` and `refs/remotes/origin/x` are both branch `x`; a remote's `HEAD` is not a branch. */
export function branchName(ref: string): string | null {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length) || null;
  if (!ref.startsWith('refs/remotes/')) return null;
  const rest = ref.slice('refs/remotes/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const name = rest.slice(slash + 1);
  return name && name !== 'HEAD' ? name : null;
}

/** `refs/remotes/origin/main` → `origin`. */
const remoteOf = (ref: string): string | null => {
  if (!ref.startsWith('refs/remotes/')) return null;
  const rest = ref.slice('refs/remotes/'.length);
  const slash = rest.indexOf('/');
  return slash > 0 ? rest.slice(0, slash) : null;
};

const countIn = (track: string, label: string): number => {
  const match = new RegExp(`${label} (\\d+)`).exec(track);
  return match ? Number(match[1]) : 0;
};

const BRANCH_FORMAT = [
  '%(refname)',
  '%(objectname:short)',
  '%(committerdate:iso-strict)',
  '%(upstream)',
  '%(upstream:track)',
].join('%09');

export const BRANCH_FORMAT_ARG = `--format=${BRANCH_FORMAT}`;

/**
 * Reads `git for-each-ref --format=<ref, short sha, date, upstream, track>`
 * over `refs/heads` and `refs/remotes`. `ahead`/`behind` come from git's own
 * tracking information, so no extra process is needed per branch.
 */
export function parseBranches(output: string, current: string | null): IGitBranch[] {
  const branches: IGitBranch[] = [];
  output.split('\n').forEach((raw) => {
    const line = raw.trim();
    if (line.length === 0) return;
    const [ref, head, date, upstream, track = ''] = line.split('\t');
    const name = branchName(ref ?? '');
    if (!name) return;
    const isRemote = (ref ?? '').startsWith('refs/remotes/');
    branches.push({
      name,
      isCurrent: !isRemote && current !== null && name === current,
      isRemote,
      remote: isRemote ? remoteOf(ref) : remoteOf(upstream ?? ''),
      head: head || null,
      ahead: countIn(track, 'ahead'),
      behind: countIn(track, 'behind'),
      lastCommitAt: date || null,
    });
  });
  return branches;
}

/* ------------------------------------------------------------------ reading */

const CACHE_TTL_MS = 30_000;
const CACHE_LIMIT = 500;

export interface WorkspaceGitReaderOptions {
  run?: GitRunner;
  now?: () => number;
  /** How long one reading is reused. Short: an explorer shows a branch as it was a moment ago. */
  ttlMs?: number;
  limit?: number;
}

const isUnavailable = (error: unknown): boolean =>
  error instanceof WorkspaceError && error.code === 'GIT_UNAVAILABLE';

/** git's own refusal of a transport the runner does not allow. */
const TRANSPORT_NOT_ALLOWED = /transport '[^']*' not allowed/i;

/**
 * A repository git could not read — a corrupt index, a checkout too large to
 * `status` inside the buffer cap, a checkout owned by another user and refused
 * by `safe.directory` — is not the same answer as "not a repository".
 *
 * The client acts on a code, and the ticket's code for git failing is
 * `GIT_UNAVAILABLE`, so a `GitCommandError` out of the reader becomes one, with
 * git's own first line of stderr as `details` (the line a developer would see
 * running the command by hand). Anything that is not a git failure — an argv
 * this module built wrong (`GitArgumentError`), a `WorkspaceError` that already
 * carries a code — passes through untouched, so a bug stays a bug.
 */
function gitFailure(error: unknown, dir: string): unknown {
  if (!(error instanceof GitCommandError)) return error;
  const reason = error.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)[0];
  // A transport git refused (`fatal: transport 'ssh' not allowed`) is not a
  // repository git could not read: nothing was connected to. The read commands
  // this module runs do not reach the network today, so this is the same
  // classification the write path makes, applied here so that a read that ever
  // does reach a remote answers with the code the client acts on.
  if (TRANSPORT_NOT_ALLOWED.test(error.stderr)) {
    const ssh = /transport 'ssh' not allowed/i.test(error.stderr);
    return new WorkspaceError(
      'REMOTE_TRANSPORT_UNSUPPORTED',
      ssh ? SSH_NOT_SUPPORTED_MESSAGE : TRANSPORT_NOT_ALLOWED_MESSAGE,
      `${error.command}: ${reason ?? 'no output'}`,
    );
  }
  return new WorkspaceError(
    'GIT_UNAVAILABLE',
    `git could not read the repository holding ${dir}`,
    `${error.command}: ${reason ?? 'no output'}`,
  );
}

export class WorkspaceGitReader {
  private readonly run: GitRunner;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly limit: number;
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(options: WorkspaceGitReaderOptions = {}) {
    this.run = options.run ?? runGit;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? CACHE_TTL_MS;
    this.limit = options.limit ?? CACHE_LIMIT;
  }

  /**
   * The repository whose work tree holds `dir`, or null when `dir` is not in
   * one. `GIT_UNAVAILABLE` when this host has no git — that is not the same
   * answer as "not a repository", so it is not swallowed.
   */
  async repositoryRoot(dir: string): Promise<string | null> {
    return this.cached(`root\n${dir}`, () => this.readRoot(dir));
  }

  /**
   * The state of the repository holding `dir`, or null when `dir` is not in
   * one.
   *
   * `null` keeps its one meaning: this directory is not git controlled. A
   * repository that is there but unreadable is an error, not a silent null, so
   * whoever called can decide — the workspace read degrades that one folder,
   * the git queries report the code.
   */
  async info(dir: string): Promise<IGitInfo | null> {
    const root = await this.repositoryRoot(dir);
    if (!root) return null;
    try {
      return await this.cached(`info\n${root}`, () => this.readInfo(dir, root));
    } catch (error) {
      throw gitFailure(error, dir);
    }
  }

  /**
   * Local and remote-tracking branches of the repository holding `dir`.
   * `NOT_A_GIT_REPO` when there is no repository there; `GIT_UNAVAILABLE` when
   * there is one and git cannot read it.
   */
  async branches(dir: string): Promise<IGitBranchList> {
    const root = await this.repositoryRoot(dir);
    if (!root) {
      throw new WorkspaceError('NOT_A_GIT_REPO', `${dir} is not inside a git repository`, dir);
    }
    try {
      return await this.cached(`branches\n${root}`, () => this.readBranches(dir));
    } catch (error) {
      throw gitFailure(error, dir);
    }
  }

  /** Drop everything cached. Used when the user asks for a refresh. */
  clear(): void {
    this.cache.clear();
  }

  private async readRoot(dir: string): Promise<string | null> {
    try {
      const out = await this.run(dir, ['rev-parse', '--show-toplevel']);
      const root = out.split('\n')[0].trim();
      return root.length > 0 ? root : null;
    } catch (error) {
      if (isUnavailable(error)) throw error;
      // "not a git repository" is an exit code, not a failure of the feature.
      if (error instanceof GitArgumentError) throw error;
      return null;
    }
  }

  /**
   * Reads the repository's state.
   *
   * `status` is the one call that is deliberately not tolerant: without it
   * there is no honest `dirty` or `changedCount`, and an info object that
   * guessed "clean" when git refused to look would be a lie in the one field
   * the badge is drawn from. A failing `status` therefore rejects here, and
   * `info()` turns that into `GIT_UNAVAILABLE` (see `gitFailure`): the workspace
   * read degrades the folder to `git: null`, the git queries report the code.
   *
   * The other two fail routinely and do have a true answer — none:
   * `rev-parse --short HEAD` on a repository with nothing committed yet, and
   * `remote -v` on one with no remotes.
   */
  private async readInfo(dir: string, root: string): Promise<IGitInfo> {
    const optional = (args: string[]): Promise<string> =>
      this.run(dir, args).catch((error) => {
        if (isUnavailable(error) || error instanceof GitArgumentError) throw error;
        return '';
      });

    const [status, headOut, remotesOut] = await Promise.all([
      this.run(dir, ['status', '--porcelain=v1', '--branch', '--untracked-files=normal']),
      optional(['rev-parse', '--short', 'HEAD']),
      optional(['remote', '-v']),
    ]);

    return {
      __typename: 'ReactoryWorkspaceGitInfo',
      repositoryRoot: root,
      isGitRepo: true,
      ...parseStatus(status),
      head: headOut.split('\n')[0].trim() || null,
      remotes: parseRemotes(remotesOut),
      sshAllowed: sshAllowed(),
    };
  }

  private async readBranches(dir: string): Promise<IGitBranchList> {
    const currentOut = await this.run(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).catch((error) => {
      if (isUnavailable(error) || error instanceof GitArgumentError) throw error;
      return ''; // detached HEAD: `symbolic-ref -q` exits 1
    });
    const current = currentOut.split('\n')[0].trim() || null;
    const refs = await this.run(dir, ['for-each-ref', BRANCH_FORMAT_ARG, 'refs/heads', 'refs/remotes']);
    const all = parseBranches(refs, current);
    return {
      __typename: 'ReactoryGitBranchList',
      current,
      local: all.filter((branch) => !branch.isRemote),
      remote: all.filter((branch) => branch.isRemote),
    };
  }

  private cached<T>(key: string, read: () => Promise<T>): Promise<T> {
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value as Promise<T>;

    const value = read();
    this.cache.delete(key);
    this.cache.set(key, { at: now, value });
    // A failed read is not remembered: the next call tries git again.
    value.catch(() => {
      if (this.cache.get(key)?.value === value) this.cache.delete(key);
    });
    while (this.cache.size > this.limit) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return value;
  }
}

/**
 * One repository per folder, rolled up for the workspace header: any repository
 * at all, whether any is dirty, and the sum of the counts. A workspace with one
 * repository is that repository's own reading, so its branch and head survive.
 * Branch, head and repositoryRoot mean nothing across several repositories and
 * are left null.
 */
export function aggregateGit(folders: Array<{ git: IGitInfo | null }>): IGitInfo | null {
  const seen = new Map<string, IGitInfo>();
  folders.forEach((folder) => {
    const info = folder.git;
    if (!info) return;
    const key = info.repositoryRoot ?? `\u0000${seen.size}`;
    if (!seen.has(key)) seen.set(key, info);
  });
  const repositories = Array.from(seen.values());
  if (repositories.length === 0) return null;
  if (repositories.length === 1) return { ...repositories[0], sshAllowed: sshAllowed() };

  const remotes: IGitRemote[] = [];
  const remoteKeys = new Set<string>();
  repositories.forEach((info) => {
    info.remotes.forEach((remote) => {
      const key = `${remote.name}\n${remote.webUrl ?? ''}`;
      if (remoteKeys.has(key)) return;
      remoteKeys.add(key);
      remotes.push(remote);
    });
  });

  return {
    __typename: 'ReactoryWorkspaceGitInfo',
    repositoryRoot: null,
    isGitRepo: true,
    branch: null,
    detached: false,
    ahead: repositories.reduce((total, info) => total + info.ahead, 0),
    behind: repositories.reduce((total, info) => total + info.behind, 0),
    head: null,
    dirty: repositories.some((info) => info.dirty),
    changedCount: repositories.reduce((total, info) => total + info.changedCount, 0),
    remotes,
    sshAllowed: sshAllowed(),
  };
}

/** True when `dir` is inside a git work tree (not when it merely holds repositories). */
export async function isGitRepo(dir: string, run: GitRunner = runGit): Promise<boolean> {
  return (await new WorkspaceGitReader({ run, ttlMs: 0 }).repositoryRoot(dir)) !== null;
}

/** The reader the workspace service uses. */
export const workspaceGit = new WorkspaceGitReader();
