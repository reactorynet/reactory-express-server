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
 * On top of that this runner is an allow-list. Only the read subcommands the
 * read model needs may run, and every argument is either one of a small set of
 * known flags or a name that obeys git's own ref-name rules. Anything else is
 * refused before a process is spawned. Nothing here can change a repository:
 * there is no `checkout`, no `branch -d`, no `fetch`, no `push`.
 */
import { execFile } from 'child_process';
import path from 'path';
import { WorkspaceError } from '../workspaceFile';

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
