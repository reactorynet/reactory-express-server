import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../../workspaceFile';
import {
  GitArgumentError,
  GitCommandError,
  SAFE_CONFIG,
  SAFE_GIT_NAME,
  assertReadArgs,
  isSafeGitName,
  runGit,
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

const git = (cwd: string, args: string[]): string =>
  String(execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })).trim();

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
