/**
 * The only place this feature starts a git process.
 *
 * Every call is `execFile('git', argv)` — never a shell, never a string built
 * from anything a caller sent. That is the shape the platform's earlier
 * read-only git helper uses — the reactor module's
 * `services/projectMetrics/gitActivity.ts`. That module is a separate checkout
 * and core must not import it, so the pattern is restated here: the repository
 * settings that could make a read start another program are switched off
 * (`SAFE_CONFIG`), the process is bounded in time and output, and it cannot
 * prompt for input.
 *
 * On top of that this runner is an allow-list, and there are two of them. The
 * read one (`assertReadArgs` / `runGit`) is only the subcommands the read model
 * needs; it cannot change a repository. The write one (`assertWriteArgs` /
 * `runGitWrite`, at the bottom of this file) is only the mutations WP-07
 * promises — `fetch`, `pull`, `push`, `branch`, `checkout` — with the extra
 * settings and the untouched environment a command that changes a repository
 * needs. In both, every argument is either one of a small set of known flags or
 * a name that obeys git's own ref-name rules, and anything else is refused
 * before a process is spawned.
 */
import { execFile } from 'child_process';
import path from 'path';
import { WorkspaceError } from '../workspaceFile';
import { gitTransportPolicy } from './transport';

// The transport constants live in `transport.ts`, beside the policy that decides
// which of them this deployment uses. Re-exported here because the runner is
// what a reader of the hardening looks at first.
export { GIT_ALLOWED_PROTOCOLS, GIT_ALLOWED_PROTOCOLS_DESKTOP, GIT_SSH_COMMAND } from './transport';

export type GitRunner = (repoPath: string, args: string[]) => Promise<string>;

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Repository settings that could make a read start another program (an
 * fsmonitor hook, signature checks, a pager), switched off.
 */
export const SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'core.pager=cat'];

/**
 * A branch, remote, tag or ref as git spells it. Everything the read model
 * asks for — `HEAD`, `refs/heads`, `refs/remotes`, `origin/main` — matches.
 */
export const SAFE_GIT_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Spellings git itself treats as syntax rather than a name. */
const FORBIDDEN_NAME_PARTS = ['..', '@{', ':(', '\\', ' ', '\t', '\n', '\r', '\0'];

/** True when `value` is a name the runner is willing to put on a git command line. */
export function isSafeGitName(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.startsWith('-')) return false;
  if (FORBIDDEN_NAME_PARTS.some((part) => value.includes(part))) return false;
  return SAFE_GIT_NAME.test(value);
}

/**
 * The read-only subcommands this module may run, with the flags each accepts
 * and whether it takes a name argument. A flag that is not listed — `--exec`,
 * `--upload-pack`, `-c`, `--output` — cannot be passed, even by a future caller
 * of this module.
 */
interface IReadCommand {
  flags: RegExp[];
  positional: 'none' | 'name';
}

const READ_COMMANDS: Record<string, IReadCommand> = {
  'rev-parse': {
    flags: [/^--show-toplevel$/, /^--abbrev-ref$/, /^--short$/, /^--is-inside-work-tree$/],
    positional: 'name',
  },
  status: {
    flags: [/^--porcelain=v1$/, /^--branch$/, /^--untracked-files=normal$/],
    positional: 'none',
  },
  'symbolic-ref': {
    flags: [/^--short$/, /^--quiet$/, /^-q$/],
    positional: 'name',
  },
  'for-each-ref': {
    // The format string is the only flag with a value; the character set keeps
    // it to git's own %(atom) grammar.
    flags: [/^--format=[A-Za-z0-9%().,_:=/+ -]+$/],
    positional: 'name',
  },
  remote: {
    flags: [/^-v$/, /^--verbose$/],
    positional: 'none',
  },
};

/** A command line this module built wrong. Never caused by user input. */
export class GitArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitArgumentError';
    Object.setPrototypeOf(this, GitArgumentError.prototype);
  }
}

/** git ran and failed. `exitCode` is null when it was killed or never started. */
export class GitCommandError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly command: string;

  constructor(command: string, exitCode: number | null, stderr: string) {
    super(`git ${command} failed (${exitCode === null ? 'no exit code' : `exit ${exitCode}`})`);
    this.name = 'GitCommandError';
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.command = command;
    Object.setPrototypeOf(this, GitCommandError.prototype);
  }
}

/**
 * Refuse a command line before anything is spawned: an unknown subcommand, an
 * unknown flag, a flag where a name belongs, or a name that is not a name.
 */
export function assertReadArgs(args: string[]): void {
  if (!Array.isArray(args) || args.length === 0) {
    throw new GitArgumentError('a git subcommand is required');
  }
  const [subcommand, ...rest] = args;
  const command = READ_COMMANDS[subcommand];
  if (!command) {
    throw new GitArgumentError(`git ${subcommand} is not a read command this service may run`);
  }
  rest.forEach((arg) => {
    if (typeof arg !== 'string' || arg.length === 0) {
      throw new GitArgumentError(`git ${subcommand} was given an empty argument`);
    }
    if (arg.startsWith('-')) {
      if (!command.flags.some((flag) => flag.test(arg))) {
        throw new GitArgumentError(`git ${subcommand} may not be given ${arg}`);
      }
      return;
    }
    if (command.positional !== 'name' || !isSafeGitName(arg)) {
      throw new GitArgumentError(`git ${subcommand} may not be given the name ${arg}`);
    }
  });
}

/**
 * Run one read-only git command in `repoPath`.
 *
 * `repoPath` must be absolute; the caller has already resolved and confined it
 * (see `ReactoryWorkspaceService`), and `-C` keeps git from walking anywhere
 * else. `GIT_OPTIONAL_LOCKS=0` stops a read from taking the index lock, so a
 * tree being browsed cannot block a fetch the user is running in their editor.
 *
 * `GIT_UNAVAILABLE` when there is no `git` on this host; `GitCommandError` when
 * git itself refuses the command; `GitArgumentError` when the command line is
 * not one of the ones above.
 */
export const runGit: GitRunner = (repoPath, args) =>
  new Promise((resolve, reject) => {
    try {
      assertReadArgs(args);
      if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath)) {
        throw new GitArgumentError('a git command needs an absolute working directory');
      }
    } catch (err) {
      reject(err);
      return;
    }

    execFile(
      'git',
      [...SAFE_CONFIG, '-C', repoPath, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '',
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(String(stdout));
          return;
        }
        const code = (error as unknown as { code?: string | number }).code;
        if (code === 'ENOENT') {
          reject(
            new WorkspaceError(
              'GIT_UNAVAILABLE',
              'git is not installed on this host',
              `Could not run git in ${repoPath}`,
            ),
          );
          return;
        }
        reject(
          new GitCommandError(
            args.join(' '),
            typeof code === 'number' ? code : null,
            String(stderr ?? ''),
          ),
        );
      },
    );
  });

/* ------------------------------------------------------------------ writing */

/**
 * Repository settings for a command that *changes* the repository: the read
 * settings (`SAFE_CONFIG`) plus the two that stop a repository's own
 * configuration from running a program this server did not choose.
 *
 * - `core.hooksPath=/dev/null` — a pre-commit, post-checkout or pre-push hook in
 *   `.git/hooks` is a script, and a repository the user opened may have one. With
 *   the hooks path pointed at a path that holds nothing, git finds no hook to run.
 * - `credential.helper=` (empty) — an empty value resets the list of credential
 *   helpers, and because a `-c` entry is read after the repository's config it
 *   clears any `credential.helper = !command` the repository carries. A helper
 *   is a program; a repository does not get to name one.
 *
 * `--no-verify` is still passed where git accepts it (push), because git checks
 * the flag before the hook path.
 */
export const SAFE_WRITE_CONFIG = [
  ...SAFE_CONFIG,
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'credential.helper=',
];

/** Pull and push wait on the network, so a write gets longer than a read. */
export const GIT_WRITE_TIMEOUT_MS = 45_000;
const GIT_WRITE_MAX_BUFFER = 2 * 1024 * 1024;

export interface IGitWriteOptions {
  /**
   * Extra environment for this one child — the askpass shim's path, and the
   * token inside the child's own environment. Never anything from a caller.
   */
  env?: Record<string, string>;
  timeoutMs?: number;
}

export type GitWriteRunner = (
  repoPath: string,
  args: string[],
  options?: IGitWriteOptions,
) => Promise<string>;

/**
 * The subcommands that may change a repository, the flags each accepts and how
 * many names it may be given.
 *
 * `--force`, `--force-with-lease`, `--exec`, `--upload-pack`, `-c` and a refspec
 * (`+main:main`, `:main`) are all absent on purpose: a refspec's `+` forces a
 * push and a leading `:` deletes a ref without going through `--delete`, and the
 * name pattern below has no `:` or `+` in it anyway, so a caller cannot reach
 * one.
 */
interface IWriteCommand {
  flags: RegExp[];
  /** The most names the subcommand may be given. */
  positionals: number;
  /** A refusal that depends on the combination of the arguments. */
  check?: (names: string[], flags: string[]) => string | null;
}

const WRITE_COMMANDS: Record<string, IWriteCommand> = {
  fetch: { flags: [/^--no-tags$/, /^--prune$/], positionals: 1 },
  pull: {
    // --ff-only is the default this service asks for: a pull that would need a
    // merge is refused by git rather than opening an editor or a conflict.
    flags: [/^--ff-only$/, /^--rebase$/, /^--no-rebase$/],
    positionals: 2,
  },
  push: {
    flags: [/^-u$/, /^--set-upstream$/, /^--no-verify$/, /^--delete$/],
    positionals: 2,
    check: (names, flags) =>
      flags.includes('--delete') && names.length < 2
        ? '--delete needs a remote and a branch name'
        : null,
  },
  branch: {
    flags: [/^-d$/, /^-D$/, /^--delete$/],
    positionals: 2,
    check: (names, flags) => {
      const deleting = flags.some((flag) => flag === '-d' || flag === '-D' || flag === '--delete');
      if (deleting && names.length > 1) return 'a branch delete takes one name';
      if (!deleting && names.length === 0) return 'a branch needs a name';
      return null;
    },
  },
  checkout: {
    flags: [/^-b$/],
    positionals: 2,
    // `git checkout <tree-ish> <path>` rewrites files; only `-b` takes two names.
    check: (names, flags) =>
      names.length > 1 && !flags.includes('-b')
        ? 'checkout takes one name unless it is creating a branch with -b'
        : null,
  },
};

/**
 * Refuse a write command line before anything is spawned: an unknown
 * subcommand, a flag the subcommand does not accept, too many names, or a name
 * that is not a name.
 */
export function assertWriteArgs(args: string[]): void {
  if (!Array.isArray(args) || args.length === 0) {
    throw new GitArgumentError('a git subcommand is required');
  }
  const [subcommand, ...rest] = args;
  const command = WRITE_COMMANDS[subcommand];
  if (!command) {
    throw new GitArgumentError(`git ${subcommand} is not a write command this service may run`);
  }

  const flags: string[] = [];
  const names: string[] = [];
  rest.forEach((arg) => {
    if (typeof arg !== 'string' || arg.length === 0) {
      throw new GitArgumentError(`git ${subcommand} was given an empty argument`);
    }
    if (arg.startsWith('-')) {
      if (!command.flags.some((flag) => flag.test(arg))) {
        throw new GitArgumentError(`git ${subcommand} may not be given ${arg}`);
      }
      flags.push(arg);
      return;
    }
    if (!isSafeGitName(arg)) {
      throw new GitArgumentError(`git ${subcommand} may not be given the name ${arg}`);
    }
    names.push(arg);
  });

  if (names.length > command.positionals) {
    throw new GitArgumentError(
      `git ${subcommand} takes at most ${command.positionals} name${command.positionals === 1 ? '' : 's'}`,
    );
  }
  const refusal = command.check ? command.check(names, flags) : null;
  if (refusal) throw new GitArgumentError(`git ${subcommand}: ${refusal}`);
}

/**
 * Run one git command that changes `repoPath` — through the same allow-list, the
 * same no-shell `execFile`, and the same bounded time and output as a read, but
 * with the settings a write needs: no hooks, no credential helper, no system or
 * global config, no transport this deployment has not allowed, and no prompt
 * that could hang the request.
 *
 * The transport policy comes from `transport.ts` and is the one thing that
 * differs by deployment: a hosted server is pinned to `file:https:http` with a
 * non-interactive ssh command and holds no key (D2), while a desktop install
 * (`IS_DESKTOP_INSTALL=true`) allows `ssh` and is given no `GIT_SSH_COMMAND` at
 * all, so ssh uses the user's own config and agent.
 *
 * The environment a caller may add (`options.env`) only ever comes from
 * `credentials.ts`: the path of an askpass shim that exists for the length of
 * this one call, and the token in this child's environment. Nothing a client
 * sends reaches argv or env.
 */
export const runGitWrite: GitWriteRunner = (repoPath, args, options = {}) =>
  new Promise((resolve, reject) => {
    try {
      assertWriteArgs(args);
      if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath)) {
        throw new GitArgumentError('a git command needs an absolute working directory');
      }
    } catch (err) {
      reject(err);
      return;
    }

    const transport = gitTransportPolicy();

    execFile(
      'git',
      [...SAFE_WRITE_CONFIG, '-C', repoPath, ...args],
      {
        timeout: options.timeoutMs ?? GIT_WRITE_TIMEOUT_MS,
        maxBuffer: GIT_WRITE_MAX_BUFFER,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          // `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_NOSYSTEM` stay in both deployments:
          // ssh takes its identity from ssh, not from git config, so a desktop
          // user's `credential.helper = osxkeychain` is neither needed here nor
          // allowed to run — a credential helper is a program this server did
          // not choose.
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ALLOW_PROTOCOL: transport.allowProtocol,
          // A hosted server pins ssh non-interactive and blind to `~/.ssh/config`;
          // a desktop install is given no `GIT_SSH_COMMAND` at all, so the user's
          // own ssh config and agent supply the identity (see transport.ts).
          ...(transport.sshCommand ? { GIT_SSH_COMMAND: transport.sshCommand } : {}),
          // A write needs the index lock, so the read runner's GIT_OPTIONAL_LOCKS=0
          // is deliberately not carried over.
          GIT_OPTIONAL_LOCKS: '1',
          GIT_ASKPASS: '',
          ...(options.env ?? {}),
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(String(stdout));
          return;
        }
        const code = (error as unknown as { code?: string | number }).code;
        if (code === 'ENOENT') {
          reject(
            new WorkspaceError(
              'GIT_UNAVAILABLE',
              'git is not installed on this host',
              `Could not run git in ${repoPath}`,
            ),
          );
          return;
        }
        reject(
          new GitCommandError(
            args.join(' '),
            typeof code === 'number' ? code : null,
            String(stderr ?? ''),
          ),
        );
      },
    );
  });