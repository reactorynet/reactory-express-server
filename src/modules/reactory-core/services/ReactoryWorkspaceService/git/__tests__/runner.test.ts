import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../../workspaceFile';
import {
  GIT_ALLOWED_PROTOCOLS,
  GIT_ALLOWED_PROTOCOLS_DESKTOP,
  GIT_SSH_COMMAND,
  GIT_WRITE_TIMEOUT_MS,
  GitArgumentError,
  GitCommandError,
  SAFE_CONFIG,
  SAFE_GIT_NAME,
  SAFE_WRITE_CONFIG,
  assertReadArgs,
  assertWriteArgs,
  isSafeGitName,
  runGit,
  runGitWrite,
} from '../runner';

/** `fs.rmSync` post-dates this repository's `@types/node`. */
const removeTree = (directory: string): void => {
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

/**
 * The author/committer identity the fixture commits need. A CI runner has an
 * empty passwd name and no gitconfig, so `git commit` there fails with "Author
 * identity unknown" unless it is told who it is — it is the test that commits,
 * not the code under test.
 */
const AUTHOR_ENV = {
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'ann@example.com',
  GIT_COMMITTER_NAME: 'Ann',
  GIT_COMMITTER_EMAIL: 'ann@example.com',
};

const git = (cwd: string, args: string[]): string =>
  String(
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      env: { ...process.env, ...AUTHOR_ENV, GIT_OPTIONAL_LOCKS: '0' },
    }),
  ).trim();

describe('assertReadArgs — the allow-list', () => {
  it('lets through the read commands the read model needs', () => {
    expect(() => assertReadArgs(['rev-parse', '--show-toplevel'])).not.toThrow();
    expect(() => assertReadArgs(['rev-parse', '--short', 'HEAD'])).not.toThrow();
    expect(() => assertReadArgs(['status', '--porcelain=v1', '--branch', '--untracked-files=normal'])).not.toThrow();
    expect(() => assertReadArgs(['symbolic-ref', '--short', '-q', 'HEAD'])).not.toThrow();
    expect(() => assertReadArgs(['for-each-ref', '--format=%(refname)%09%(objectname:short)', 'refs/heads', 'refs/remotes'])).not.toThrow();
    expect(() => assertReadArgs(['remote', '-v'])).not.toThrow();
  });

  it('refuses every command that could change a repository', () => {
    ['checkout', 'branch', 'commit', 'fetch', 'pull', 'push', 'reset', 'clean', 'config', 'clone', 'remote', 'worktree', 'gc'].forEach(
      (subcommand) => {
        expect(() => assertReadArgs(subcommand === 'remote' ? [subcommand, 'add', 'origin'] : [subcommand])).toThrow(
          GitArgumentError,
        );
      },
    );
  });

  it('refuses a flag the command does not accept', () => {
    expect(() => assertReadArgs(['rev-parse', '--exec=/bin/sh'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['rev-parse', '-c', 'core.pager=less'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['status', '--ignored'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['for-each-ref', '--format=%(refname)', '--shell'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['for-each-ref', '--format=$(id)'])).toThrow(GitArgumentError);
  });

  it('refuses a name where the command takes none, and a name that is not a name', () => {
    expect(() => assertReadArgs(['status', 'HEAD'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['remote', 'origin'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['rev-parse', '--show-toplevel', '-e'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['rev-parse', 'origin/../etc'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['rev-parse', '@{u}'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['for-each-ref', ':(top)secret', '--format=%(refname)'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['rev-parse', 'HEAD;rm -rf /'])).toThrow(GitArgumentError);
    expect(() => assertReadArgs(['rev-parse', ''])).toThrow(GitArgumentError);
  });

  it('refuses an empty command line', () => {
    expect(() => assertReadArgs([])).toThrow(GitArgumentError);
  });

  it('names: the pattern is the one git itself uses for branches, remotes and refs', () => {
    expect(SAFE_GIT_NAME.test('refs/heads')).toBe(true);
    ['HEAD', 'refs/heads', 'refs/remotes', 'origin/main', 'feature/x-1.0'].forEach((name) =>
      expect(isSafeGitName(name)).toBe(true),
    );
    ['', '-x', '--force', 'a..b', 'a@{b', 'a:(b', 'a b', 'a\\b', '/abs', '.hidden'].forEach((name) =>
      expect(isSafeGitName(name)).toBe(false),
    );
  });
});

describe('runGit', () => {
  let tmp: string;
  let notARepo: string;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-runner-')));
    git(tmp, ['init', '-q', '-b', 'main']);
    notARepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-plain-')));
  });

  afterAll(() => {
    removeTree(tmp);
    removeTree(notARepo);
  });

  it('spawns git directly with the safe config, a -C, and no interactive env', async () => {
    const childProcess = require('child_process');
    const spy = jest.spyOn(childProcess, 'execFile').mockImplementation(((
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, 'ok\n', '');
    }) as never);

    let call: unknown[] = [];
    try {
      await expect(runGit(tmp, ['rev-parse', '--show-toplevel'])).resolves.toBe('ok\n');
      call = spy.mock.calls[0] as unknown[];
    } finally {
      spy.mockRestore();
    }

    const [file, args, options] = call as [
      string,
      string[],
      { env: Record<string, string>; timeout: number; maxBuffer: number; windowsHide: boolean },
    ];
    expect(file).toBe('git');
    expect(args).toEqual([...SAFE_CONFIG, '-C', tmp, 'rev-parse', '--show-toplevel']);
    expect(options.env.GIT_OPTIONAL_LOCKS).toBe('0');
    expect(options.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(options.env.GIT_ASKPASS).toBe('');
    expect(options.timeout).toBe(15_000);
    expect(options.maxBuffer).toBeGreaterThan(0);
    expect(options.windowsHide).toBe(true);
    // No shell: the argv is an array handed straight to execFile, and the only
    // `-c` entries are the three fixed settings, never a caller's value.
    expect(args.filter((arg) => arg === '-c')).toHaveLength(3);
    expect(args.slice(0, SAFE_CONFIG.length)).toEqual(SAFE_CONFIG);
  });

  it('runs a real read in a repository', async () => {
    await expect(runGit(tmp, ['rev-parse', '--show-toplevel'])).resolves.toMatch(new RegExp(`${tmp.split('/').pop()}`));
  });

  it('refuses a command line that is not on the allow-list without spawning anything', async () => {
    await expect(runGit(tmp, ['commit', '-m', 'x'])).rejects.toBeInstanceOf(GitArgumentError);
    await expect(runGit(tmp, ['rev-parse', '--show-toplevel', '--exec=x'])).rejects.toBeInstanceOf(GitArgumentError);
  });

  it('refuses a working directory that is not absolute', async () => {
    await expect(runGit('relative/path', ['rev-parse', '--show-toplevel'])).rejects.toBeInstanceOf(GitArgumentError);
  });

  it('fails with GitCommandError when the directory is not a repository', async () => {
    await expect(runGit(notARepo, ['rev-parse', '--show-toplevel'])).rejects.toBeInstanceOf(GitCommandError);
    await expect(runGit(notARepo, ['status', '--porcelain=v1', '--branch'])).rejects.toBeInstanceOf(GitCommandError);
  });

  it('reports GIT_UNAVAILABLE when there is no git on the host', async () => {
    const saved = process.env.PATH;
    process.env.PATH = '/nonexistent-react-test-bin';
    try {
      const error = await runGit(tmp, ['rev-parse', '--show-toplevel']).catch((err) => err);
      expect(error).toBeInstanceOf(WorkspaceError);
      expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('assertWriteArgs — the write allow-list (WP-07, §6.2)', () => {
  it('lets through the mutations the service offers, and only those shapes', () => {
    expect(() => assertWriteArgs(['fetch', 'origin'])).not.toThrow();
    expect(() => assertWriteArgs(['fetch'])).not.toThrow();
    expect(() => assertWriteArgs(['pull', '--ff-only', 'origin', 'main'])).not.toThrow();
    expect(() => assertWriteArgs(['pull', '--rebase', 'origin'])).not.toThrow();
    expect(() => assertWriteArgs(['push', '--no-verify', '-u', 'origin', 'feature/x'])).not.toThrow();
    expect(() => assertWriteArgs(['push', '--no-verify', 'origin', '--delete', 'feature/x'])).not.toThrow();
    expect(() => assertWriteArgs(['branch', 'feature/x'])).not.toThrow();
    expect(() => assertWriteArgs(['branch', 'feature/x', 'main'])).not.toThrow();
    expect(() => assertWriteArgs(['branch', '-d', 'feature/x'])).not.toThrow();
    expect(() => assertWriteArgs(['branch', '-D', 'feature/x'])).not.toThrow();
    expect(() => assertWriteArgs(['checkout', 'feature/x'])).not.toThrow();
    expect(() => assertWriteArgs(['checkout', '-b', 'feature/x', 'main'])).not.toThrow();
  });

  it('refuses every flag that could force, exec, re-point git or rewrite the config', () => {
    [
      ['push', '--force', 'origin', 'main'],
      ['push', '--force-with-lease', 'origin', 'main'],
      ['push', '-f', 'origin', 'main'],
      ['push', '--exec=/bin/sh', 'origin', 'main'],
      ['push', '--upload-pack=/bin/sh', 'origin', 'main'],
      ['push', '--receive-pack=/bin/sh', 'origin', 'main'],
      ['push', '-c', 'core.pager=less', 'origin', 'main'],
      ['push', '--mirror', 'origin'],
      ['push', '--all', 'origin'],
      ['push', '--prune', 'origin'],
      ['pull', '--strategy=ours', 'origin'],
      ['pull', '--no-verify', 'origin'],
      ['branch', '--move', 'a', 'b'],
      ['branch', '-m', 'a', 'b'],
      ['branch', '--set-upstream-to=origin/main'],
      ['checkout', '--', 'file.txt'],
      ['checkout', '-f', 'main'],
      ['checkout', '--ours', 'file.txt'],
      ['-c', 'core.pager=cat', 'push', 'origin', 'main'],
    ].forEach((args) => {
      expect(() => assertWriteArgs(args)).toThrow(GitArgumentError);
    });
  });

  it('refuses a refspec: `+main` forces and `:main` deletes without --delete', () => {
    expect(() => assertWriteArgs(['push', 'origin', '+main:main'])).toThrow(GitArgumentError);
    expect(() => assertWriteArgs(['push', 'origin', ':main'])).toThrow(GitArgumentError);
    expect(() => assertWriteArgs(['push', 'origin', 'HEAD~1:main'])).toThrow(GitArgumentError);
  });

  it('refuses a name that is not a name', () => {
    ['-x', '--force', 'a..b', 'a@{b', 'a:(b', 'a b', 'a\\b', '/abs', 'a;rm -rf /'].forEach((name) => {
      expect(() => assertWriteArgs(['branch', name])).toThrow(GitArgumentError);
      expect(() => assertWriteArgs(['push', 'origin', name])).toThrow(GitArgumentError);
    });
  });

  it('refuses an unknown subcommand, too many names, and the wrong shape', () => {
    ['commit', 'reset', 'clean', 'config', 'remote', 'merge', 'rebase', 'gc', 'worktree', 'clone'].forEach(
      (subcommand) => {
        expect(() => assertWriteArgs([subcommand, 'x'])).toThrow(GitArgumentError);
      },
    );
    expect(() => assertWriteArgs(['push', 'origin', 'main', 'extra'])).toThrow(GitArgumentError);
    expect(() => assertWriteArgs(['push', 'origin', '--delete'])).toThrow(GitArgumentError);
    // Two names on a checkout mean `<tree-ish> <path>` — which rewrites files.
    expect(() => assertWriteArgs(['checkout', 'main', 'file.txt'])).toThrow(GitArgumentError);
    expect(() => assertWriteArgs(['branch'])).toThrow(GitArgumentError);
    expect(() => assertWriteArgs([])).toThrow(GitArgumentError);
  });
});

describe('runGitWrite — the environment a mutation runs in (WP-07, §6.3-6.4)', () => {
  let tmp: string;
  let savedDesktop: string | undefined;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-write-runner-')));
    git(tmp, ['init', '-q', '-b', 'main']);
  });

  afterAll(() => removeTree(tmp));

  // The transport policy is read from the environment, so each test states the
  // deployment it is testing: this suite is about the hosted pin, the one below
  // about the desktop install. IS_DESKTOP_INSTALL=true is set on a developer's
  // own machine, which is exactly where the desktop branch belongs — but a test
  // that inherited it would prove nothing about the hosted one.
  beforeEach(() => {
    savedDesktop = process.env.IS_DESKTOP_INSTALL;
    process.env.IS_DESKTOP_INSTALL = 'false';
  });

  afterEach(() => {
    if (savedDesktop === undefined) delete process.env.IS_DESKTOP_INSTALL;
    else process.env.IS_DESKTOP_INSTALL = savedDesktop;
  });

  it('spawns git with the write config, no hooks, no credential helper and no interactive env', async () => {
    const childProcess = require('child_process');
    const spy = jest.spyOn(childProcess, 'execFile').mockImplementation(((
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, 'ok\n', '');
    }) as never);

    let call: unknown[] = [];
    try {
      await expect(runGitWrite(tmp, ['push', '--no-verify', 'origin', 'main'])).resolves.toBe('ok\n');
      call = spy.mock.calls[0] as unknown[];
    } finally {
      spy.mockRestore();
    }

    const [file, args, options] = call as [
      string,
      string[],
      { env: Record<string, string>; timeout: number; maxBuffer: number; windowsHide: boolean },
    ];
    expect(file).toBe('git');
    expect(args).toEqual([...SAFE_WRITE_CONFIG, '-C', tmp, 'push', '--no-verify', 'origin', 'main']);

    // The repository cannot run a hook or name a credential helper.
    expect(args).toContain('core.hooksPath=/dev/null');
    expect(args).toContain('credential.helper=');
    expect(args.filter((arg) => arg === '-c')).toHaveLength(5);

    // No prompt, no system or global config, no transport this server has not
    // allowed, no ssh config, and a lock (this is a write).
    expect(options.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(options.env.GIT_ASKPASS).toBe('');
    expect(options.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(options.env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(options.env.GIT_ALLOW_PROTOCOL).toBe(GIT_ALLOWED_PROTOCOLS);
    expect(options.env.GIT_ALLOW_PROTOCOL).toBe('file:https:http');
    expect(options.env.GIT_SSH_COMMAND).toBe(GIT_SSH_COMMAND);
    expect(options.env.GIT_SSH_COMMAND).toContain('-F /dev/null');
    expect(options.env.GIT_OPTIONAL_LOCKS).toBe('1');
    expect(options.timeout).toBe(GIT_WRITE_TIMEOUT_MS);
    expect(options.maxBuffer).toBeGreaterThan(0);
    expect(options.windowsHide).toBe(true);
  });

  it('desktop: allows ssh and sets no GIT_SSH_COMMAND, so the user ssh config supplies the identity', async () => {
    process.env.IS_DESKTOP_INSTALL = 'true';
    const childProcess = require('child_process');
    const spy = jest.spyOn(childProcess, 'execFile').mockImplementation(((
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, 'ok\n', '');
    }) as never);

    let env: Record<string, string | undefined> = {};
    try {
      await expect(runGitWrite(tmp, ['pull', '--ff-only', 'origin', 'main'])).resolves.toBe('ok\n');
      env = (spy.mock.calls[0] as unknown as [string, string[], { env: Record<string, string | undefined> }])[2].env;
    } finally {
      spy.mockRestore();
    }

    // ssh is a transport this deployment may use, and nothing the server pins
    // stands between git and the user's own ssh config and agent: `-F /dev/null`
    // there would discard `Host github.com / IdentityFile …` and fail with
    // `Permission denied (publickey)`.
    expect(env.GIT_ALLOW_PROTOCOL).toBe(GIT_ALLOWED_PROTOCOLS_DESKTOP);
    expect(env.GIT_ALLOW_PROTOCOL).toBe('file:https:http:ssh');
    expect(env.GIT_ALLOW_PROTOCOL).toContain('ssh');
    expect(env.GIT_SSH_COMMAND).toBeUndefined();

    // Everything else a write is hardened with is unchanged on a desktop install.
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(env.GIT_ASKPASS).toBe('');
    expect(env.GIT_OPTIONAL_LOCKS).toBe('1');
  });

  it('lets the caller add to the child environment and nothing else', async () => {
    const childProcess = require('child_process');
    const spy = jest.spyOn(childProcess, 'execFile').mockImplementation(((
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, 'ok\n', '');
    }) as never);

    let env: Record<string, string> = {};
    try {
      await runGitWrite(tmp, ['fetch', 'origin'], { env: { GIT_ASKPASS: '/tmp/shim.sh' } });
      env = (spy.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env;
    } finally {
      spy.mockRestore();
    }

    // The askpass shim is the one thing a caller may point git at, and the
    // rest of the hardening is still in place beside it.
    expect(env.GIT_ASKPASS).toBe('/tmp/shim.sh');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
  });

  it('refuses a command line that is not on the write allow-list without spawning anything', async () => {
    await expect(runGitWrite(tmp, ['push', '--force', 'origin', 'main'])).rejects.toBeInstanceOf(GitArgumentError);
    await expect(runGitWrite(tmp, ['commit', '-m', 'x'])).rejects.toBeInstanceOf(GitArgumentError);
    await expect(runGitWrite('relative/path', ['fetch'])).rejects.toBeInstanceOf(GitArgumentError);
  });

  it('runs a real write: a branch is created and the runner reports nothing', async () => {
    // A branch needs a commit to point at.
    git(tmp, ['commit', '-q', '--allow-empty', '-m', 'seed']);
    await expect(runGitWrite(tmp, ['branch', 'feature/from-runner'])).resolves.toBe('');
    expect(git(tmp, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toContain(
      'feature/from-runner',
    );
  });
});