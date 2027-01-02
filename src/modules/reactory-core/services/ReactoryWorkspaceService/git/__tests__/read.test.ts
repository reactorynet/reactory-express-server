import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../../workspaceFile';
import {
  WorkspaceGitReader,
  aggregateGit,
  branchName,
  commitUrl,
  isGitRepo,
  parseBranches,
  parseRemotes,
  parseStatus,
  remoteWebUrl,
  safeRemoteUrl,
} from '../read';
import { GitCommandError, runGit, type GitRunner } from '../runner';
import type { IGitInfo } from '../read';

/** `fs.rmSync` post-dates this repository's `@types/node`. */
const removeTree = (directory: string): void => {
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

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

const initRepo = (directory: string, branch: string): void => {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, ['init', '-q', '-b', branch]);
  git(directory, ['config', 'commit.gpgsign', 'false']);
};

const commit = (cwd: string, message: string): string => {
  git(cwd, ['commit', '-q', '--allow-empty', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
};

describe('remoteWebUrl / safeRemoteUrl (D2 — no credentials leave the server)', () => {
  it('turns every remote shape into its https page', () => {
    expect(remoteWebUrl('https://github.com/reactory/server.git')).toBe('https://github.com/reactory/server');
    expect(remoteWebUrl('https://ghp_supersecrettoken@github.com/reactory/server.git')).toBe(
      'https://github.com/reactory/server',
    );
    expect(remoteWebUrl('https://user:password@gitlab.example.com/team/app.git')).toBe(
      'https://gitlab.example.com/team/app',
    );
    expect(remoteWebUrl('git@github.com:reactory/server.git')).toBe('https://github.com/reactory/server');
    expect(remoteWebUrl('ssh://git@bitbucket.org/team/app.git')).toBe('https://bitbucket.org/team/app');
    expect(remoteWebUrl('/srv/git/private.git')).toBeNull();
  });

  it('builds a commit page for the hosts that have one', () => {
    expect(commitUrl('https://github.com/reactory/server.git', 'abc1234')).toBe(
      'https://github.com/reactory/server/commit/abc1234',
    );
    expect(commitUrl('https://gitlab.example.com/team/app.git', 'abc1234')).toBe(
      'https://gitlab.example.com/team/app/-/commit/abc1234',
    );
    expect(commitUrl('https://bitbucket.org/team/app.git', 'abc1234')).toBe(
      'https://bitbucket.org/team/app/commits/abc1234',
    );
    expect(commitUrl(null, 'abc1234')).toBeNull();
  });

  it('keeps the raw address only when it holds nothing that could be a credential', () => {
    expect(safeRemoteUrl('https://github.com/reactory/server.git')).toBe('https://github.com/reactory/server.git');
    expect(safeRemoteUrl('https://ghp_supersecrettoken@github.com/reactory/server.git')).toBeNull();
    expect(safeRemoteUrl('https://user:pass@github.com/reactory/server.git')).toBeNull();
    expect(safeRemoteUrl('https://github.com/reactory/server.git?token=abc')).toBeNull();
    expect(safeRemoteUrl('git@github.com:reactory/server.git')).toBeNull();
    expect(safeRemoteUrl('/srv/git/private.git')).toBeNull();
    // A `host:path` with no login is a remote, not a credential.
    expect(safeRemoteUrl('github.com:reactory/server.git')).toBe('github.com:reactory/server.git');
    // A scheme that cannot be parsed is not a URL we will hand out.
    expect(safeRemoteUrl('https://')).toBeNull();
    expect(safeRemoteUrl('https://[not-a-host/team/app.git')).toBeNull();
  });

  it('reads `git remote -v`, one entry per remote, fetch URL preferred', () => {
    const output = [
      'origin\thttps://ghp_token@github.com/reactory/server.git (fetch)',
      'origin\thttps://ghp_token@github.com/reactory/server.git (push)',
      'upstream\thttps://github.com/reactory/upstream.git (fetch)',
      '',
    ].join('\n');

    expect(parseRemotes(output)).toEqual([
      { name: 'origin', webUrl: 'https://github.com/reactory/server', protocol: 'https' },
      {
        name: 'upstream',
        webUrl: 'https://github.com/reactory/upstream',
        url: 'https://github.com/reactory/upstream.git',
        protocol: 'https',
      },
    ]);
  });

  it('names the transport of each remote — both spellings of ssh, and a local path', () => {
    const output = [
      'origin\tgit@github.com:reactorynet/reactory-express-server.git (fetch)',
      'origin\tgit@github.com:reactorynet/reactory-express-server.git (push)',
      'upstream\tssh://git@github.com/reactory/upstream.git (fetch)',
      'mirror\t/srv/git/mirror.git (fetch)',
      '',
    ].join('\n');

    expect(parseRemotes(output)).toEqual([
      // An scp-like remote has no scheme: `protocol` has to be read from the colon.
      { name: 'origin', webUrl: 'https://github.com/reactorynet/reactory-express-server', protocol: 'ssh' },
      { name: 'upstream', webUrl: 'https://github.com/reactory/upstream', protocol: 'ssh' },
      { name: 'mirror', webUrl: null, protocol: 'file' },
    ]);
  });

  it('reports `protocol: ssh` whatever this deployment allows — that is what sshAllowed is for', () => {
    const saved = process.env.IS_DESKTOP_INSTALL;
    try {
      // A hosted server refuses to USE the remote, but its address is still ssh.
      process.env.IS_DESKTOP_INSTALL = 'false';
      const [remote] = parseRemotes('origin\tgit@github.com:reactorynet/nope.git (fetch)\n');
      expect(remote.protocol).toBe('ssh');
    } finally {
      if (saved === undefined) delete process.env.IS_DESKTOP_INSTALL;
      else process.env.IS_DESKTOP_INSTALL = saved;
    }
  });
});

describe('parseStatus', () => {
  it('reads the branch, the tracking counts and the changed entries', () => {
    const output = ['## main...origin/main [ahead 1, behind 2]', ' M src/index.ts', '?? notes.md', ''].join('\n');

    expect(parseStatus(output)).toEqual({
      branch: 'main',
      detached: false,
      ahead: 1,
      behind: 2,
      dirty: true,
      changedCount: 2,
    });
  });

  it('reports a detached HEAD and a clean tree', () => {
    expect(parseStatus('## HEAD (no branch)\n')).toEqual({
      branch: null,
      detached: true,
      ahead: 0,
      behind: 0,
      dirty: false,
      changedCount: 0,
    });
  });

  it('reads a branch that has no upstream, and a repository with no commits yet', () => {
    expect(parseStatus('## main\n').branch).toBe('main');
    expect(parseStatus('## No commits yet on trunk\n')).toEqual({
      branch: 'trunk',
      detached: false,
      ahead: 0,
      behind: 0,
      dirty: false,
      changedCount: 0,
    });
  });
});

describe('parseBranches', () => {
  it('splits a ref into its branch name, remote and tracking counts, and skips origin/HEAD', () => {
    const output = [
      'refs/heads/main\tabc1234\t2026-12-30T10:00:00+02:00\trefs/remotes/origin/main\t[ahead 1, behind 2]',
      'refs/heads/feature\tabc1235\t2026-12-29T10:00:00+02:00\t\t',
      'refs/remotes/origin/main\tabc1236\t2026-12-28T10:00:00+02:00\t\t',
      'refs/remotes/origin/feature\tabc1237\t2026-12-27T10:00:00+02:00\t\t',
      'refs/remotes/origin/HEAD\tabc1236\t2026-12-28T10:00:00+02:00\t\t',
      '',
    ].join('\n');

    expect(parseBranches(output, 'main')).toEqual([
      {
        name: 'main',
        isCurrent: true,
        isRemote: false,
        remote: 'origin',
        head: 'abc1234',
        ahead: 1,
        behind: 2,
        lastCommitAt: '2026-12-30T10:00:00+02:00',
      },
      {
        name: 'feature',
        isCurrent: false,
        isRemote: false,
        remote: null,
        head: 'abc1235',
        ahead: 0,
        behind: 0,
        lastCommitAt: '2026-12-29T10:00:00+02:00',
      },
      {
        name: 'main',
        isCurrent: false,
        isRemote: true,
        remote: 'origin',
        head: 'abc1236',
        ahead: 0,
        behind: 0,
        lastCommitAt: '2026-12-28T10:00:00+02:00',
      },
      {
        name: 'feature',
        isCurrent: false,
        isRemote: true,
        remote: 'origin',
        head: 'abc1237',
        ahead: 0,
        behind: 0,
        lastCommitAt: '2026-12-27T10:00:00+02:00',
      },
    ]);
  });

  it('branchName strips the ref prefix, and a remote HEAD is not a branch', () => {
    expect(branchName('refs/heads/main')).toBe('main');
    expect(branchName('refs/remotes/origin/feature/x')).toBe('feature/x');
    expect(branchName('refs/remotes/origin/HEAD')).toBeNull();
    expect(branchName('refs/tags/v1')).toBeNull();
  });
});

describe('aggregateGit', () => {
  const info = (overrides: Partial<IGitInfo>): IGitInfo => ({
    __typename: 'ReactoryWorkspaceGitInfo',
    repositoryRoot: '/r',
    isGitRepo: true,
    branch: 'main',
    detached: false,
    ahead: 0,
    behind: 0,
    head: 'abc1234',
    dirty: false,
    changedCount: 0,
    remotes: [],
    sshAllowed: false,
    ...overrides,
  });

  it('is null when no folder is a repository', () => {
    expect(aggregateGit([{ git: null }, { git: null }])).toBeNull();
  });

  it('reports a single repository as that repository', () => {
    const only = info({ branch: 'feature', ahead: 2 });
    // `sshAllowed` is the deployment's, so the roll-up re-reads it rather than
    // taking the folder's copy — everything else is that repository's own.
    expect(aggregateGit([{ git: null }, { git: only }])).toEqual({
      ...only,
      sshAllowed: process.env.IS_DESKTOP_INSTALL === 'true',
    });
  });

  it('carries whether this deployment may use ssh, on the roll-up as on a folder', () => {
    const saved = process.env.IS_DESKTOP_INSTALL;
    try {
      process.env.IS_DESKTOP_INSTALL = 'true';
      const desktop = aggregateGit([{ git: info({ repositoryRoot: '/a' }) }, { git: info({ repositoryRoot: '/b' }) }]);
      expect(desktop?.sshAllowed).toBe(true);

      process.env.IS_DESKTOP_INSTALL = 'false';
      const hosted = aggregateGit([{ git: info({ repositoryRoot: '/a' }) }, { git: info({ repositoryRoot: '/b' }) }]);
      expect(hosted?.sshAllowed).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.IS_DESKTOP_INSTALL;
      else process.env.IS_DESKTOP_INSTALL = saved;
    }
  });

  it('rolls several repositories up: counts summed, dirty as any, remotes deduped, branch and head left null', () => {
    const result = aggregateGit([
      { git: info({ repositoryRoot: '/a', ahead: 1, changedCount: 2, dirty: true, remotes: [{ name: 'origin', webUrl: 'https://x/a', url: 'https://x/a.git', protocol: 'https' }] }) },
      { git: info({ repositoryRoot: '/a', ahead: 9, changedCount: 9, dirty: true }) },
      { git: info({ repositoryRoot: '/b', behind: 3, remotes: [{ name: 'origin', webUrl: 'https://x/a', protocol: 'https' }, { name: 'upstream', webUrl: 'https://x/b', protocol: 'ssh' }] }) },
    ]);

    expect(result).toEqual({
      __typename: 'ReactoryWorkspaceGitInfo',
      repositoryRoot: null,
      isGitRepo: true,
      branch: null,
      detached: false,
      ahead: 1,
      behind: 3,
      head: null,
      dirty: true,
      changedCount: 2,
      remotes: [
        { name: 'origin', webUrl: 'https://x/a', url: 'https://x/a.git', protocol: 'https' },
        { name: 'upstream', webUrl: 'https://x/b', protocol: 'ssh' },
      ],
      sshAllowed: process.env.IS_DESKTOP_INSTALL === 'true',
    });
  });
});

describe('WorkspaceGitReader against real repositories', () => {
  let tmp: string;
  let repo: string;
  let plain: string;
  let firstRepo: string;
  let secondRepo: string;
  let detachedRepo: string;
  let emptyRepo: string;
  let corruptRepo: string;
  let emptyDir: string;
  let mainHead: string;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-read-')));
    repo = path.join(tmp, 'repo');
    plain = path.join(tmp, 'plain');
    firstRepo = path.join(plain, 'first');
    secondRepo = path.join(plain, 'second');
    detachedRepo = path.join(tmp, 'detached');
    emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });

    // A repository with a branch, an upstream it is one commit ahead of, a
    // modified file, an untracked file and a token-bearing remote.
    initRepo(repo, 'main');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n', 'utf8');
    git(repo, ['add', 'tracked.txt']);
    git(repo, ['commit', '-q', '-m', 'one']);
    git(repo, ['remote', 'add', 'origin', 'https://ghp_supersecrettoken@github.com/reactory/server.git']);
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    git(repo, ['branch', '--set-upstream-to=origin/main', 'main']);
    mainHead = commit(repo, 'two');
    git(repo, ['branch', 'feature']);
    git(repo, ['update-ref', 'refs/remotes/origin/feature', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n', 'utf8');

    // Two repositories inside one plain directory (Q1).
    initRepo(firstRepo, 'trunk');
    commit(firstRepo, 'first');
    initRepo(secondRepo, 'develop');
    commit(secondRepo, 'second');

    // A detached HEAD.
    initRepo(detachedRepo, 'main');
    commit(detachedRepo, 'a');
    git(detachedRepo, ['checkout', '-q', '--detach', 'HEAD']);

    // A repository with nothing committed yet: no HEAD to shorten, no branch
    // tip, but still a repository.
    emptyRepo = path.join(tmp, 'unborn');
    initRepo(emptyRepo, 'trunk');

    // A repository git itself refuses: a damaged index. `rev-parse` and
    // `for-each-ref` still answer, `status` exits 128 — the reviewer's probe.
    corruptRepo = path.join(tmp, 'corrupt');
    initRepo(corruptRepo, 'main');
    commit(corruptRepo, 'a');
    fs.writeFileSync(path.join(corruptRepo, '.git', 'index'), 'garbage', 'utf8');
  });

  afterAll(() => removeTree(tmp));

  const reader = () => new WorkspaceGitReader({ ttlMs: 0 });

  it('resolves the repository root, and reports nothing for a directory that is not in one', async () => {
    const underTest = reader();

    await expect(underTest.repositoryRoot(repo)).resolves.toBe(repo);
    await expect(underTest.repositoryRoot(plain)).resolves.toBeNull();
    await expect(underTest.repositoryRoot(emptyDir)).resolves.toBeNull();
    // A directory inside a repository resolves to that repository.
    await expect(underTest.repositoryRoot(path.join(repo, 'sub', 'dir'))).resolves.toBeNull();
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    await expect(underTest.repositoryRoot(path.join(repo, 'sub'))).resolves.toBe(repo);

    await expect(isGitRepo(repo)).resolves.toBe(true);
    await expect(isGitRepo(plain)).resolves.toBe(false);
  });

  it('reads branch, ahead/behind, head, dirty and changed count', async () => {
    const info = await reader().info(repo);

    expect(info).toEqual({
      __typename: 'ReactoryWorkspaceGitInfo',
      repositoryRoot: repo,
      isGitRepo: true,
      branch: 'main',
      detached: false,
      ahead: 1,
      behind: 0,
      head: mainHead.slice(0, 7),
      dirty: true,
      changedCount: 2,
      remotes: [{ name: 'origin', webUrl: 'https://github.com/reactory/server', protocol: 'https' }],
      sshAllowed: process.env.IS_DESKTOP_INSTALL === 'true',
    });
  });

  it('reports whether this deployment may use an ssh remote — true only on a desktop install', async () => {
    const saved = process.env.IS_DESKTOP_INSTALL;
    try {
      process.env.IS_DESKTOP_INSTALL = 'true';
      expect((await reader().info(repo))?.sshAllowed).toBe(true);
      process.env.IS_DESKTOP_INSTALL = 'false';
      expect((await reader().info(repo))?.sshAllowed).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.IS_DESKTOP_INSTALL;
      else process.env.IS_DESKTOP_INSTALL = saved;
    }
  });

  it('leaves the raw remote out when it carries a token (D2)', async () => {
    const info = await reader().info(repo);

    expect(info?.remotes).toEqual([
      { name: 'origin', webUrl: 'https://github.com/reactory/server', protocol: 'https' },
    ]);
    expect(JSON.stringify(info)).not.toContain('ghp_supersecrettoken');
  });

  it('reports null for a directory that is not a repository', async () => {
    await expect(reader().info(plain)).resolves.toBeNull();
    await expect(reader().info(emptyDir)).resolves.toBeNull();
  });

  it('reports a detached HEAD with no branch', async () => {
    const info = await reader().info(detachedRepo);

    expect(info?.branch).toBeNull();
    expect(info?.detached).toBe(true);
  });

  it('lists local and remote-tracking branches with their remote and tip', async () => {
    const list = await reader().branches(repo);

    expect(list.__typename).toBe('ReactoryGitBranchList');
    expect(list.current).toBe('main');

    const local = list.local.map((branch) => ({ ...branch, head: branch.head !== null, lastCommitAt: branch.lastCommitAt !== null }));
    expect(local).toEqual([
      { name: 'feature', isCurrent: false, isRemote: false, remote: null, head: true, ahead: 0, behind: 0, lastCommitAt: true },
      { name: 'main', isCurrent: true, isRemote: false, remote: 'origin', head: true, ahead: 1, behind: 0, lastCommitAt: true },
    ]);
    expect(list.remote.map((branch) => branch.name)).toEqual(['feature', 'main']);
    expect(list.remote.every((branch) => branch.isRemote && branch.remote === 'origin' && !branch.isCurrent)).toBe(true);
    expect(list.remote[0].lastCommitAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('refuses to list branches of a directory that is not a repository', async () => {
    const error = await reader()
      .branches(plain)
      .catch((err) => err);

    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe('NOT_A_GIT_REPO');
  });

  it('gives each repository inside a plain directory its own state (Q1)', async () => {
    const underTest = reader();

    await expect(underTest.repositoryRoot(plain)).resolves.toBeNull();
    const [first, second] = await Promise.all([underTest.info(firstRepo), underTest.info(secondRepo)]);
    expect(first?.repositoryRoot).toBe(firstRepo);
    expect(first?.branch).toBe('trunk');
    expect(second?.repositoryRoot).toBe(secondRepo);
    expect(second?.branch).toBe('develop');
  });

  it('serves a second read within the TTL from the cache, and reads again after it', async () => {
    let now = 1_000_000;
    const calls: string[][] = [];
    const spy: GitRunner = jest.fn((directory, args) => {
      calls.push(args);
      return runGit(directory, args);
    });
    const underTest = new WorkspaceGitReader({ run: spy, now: () => now, ttlMs: 30_000 });

    const first = await underTest.info(repo);
    const afterFirst = calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    const second = await underTest.info(repo);
    expect(calls.length).toBe(afterFirst);
    expect(second).toEqual(first);

    // A different directory in the same repository costs one `rev-parse` to find
    // the root, then reuses the reading itself.
    fs.mkdirSync(path.join(repo, 'nested-folder'), { recursive: true });
    const third = await underTest.info(path.join(repo, 'nested-folder'));
    expect(calls.length).toBe(afterFirst + 1);
    expect(calls[calls.length - 1]).toEqual(['rev-parse', '--show-toplevel']);
    expect(third).toEqual(first);

    now += 31_000;
    const beforeExpiry = calls.length;
    await underTest.info(repo);
    expect(calls.length).toBeGreaterThan(beforeExpiry);
  });

  it('does not remember a failed read', async () => {
    let failNextStatus = true;
    const flaky: GitRunner = (directory, args) => {
      if (args[0] === 'status' && failNextStatus) {
        failNextStatus = false;
        return Promise.reject(new Error('boom'));
      }
      return runGit(directory, args);
    };
    const underTest = new WorkspaceGitReader({ run: flaky, ttlMs: 30_000 });

    await expect(underTest.info(repo)).rejects.toThrow('boom');
    await expect(underTest.info(repo)).resolves.toMatchObject({ branch: 'main' });
  });

  it('reads a repository with nothing committed yet: no head, but still a repository', async () => {
    const info = await reader().info(emptyRepo);

    // `rev-parse --short HEAD` fails here, and that failure has a true answer: none.
    expect(info).toEqual({
      __typename: 'ReactoryWorkspaceGitInfo',
      repositoryRoot: emptyRepo,
      isGitRepo: true,
      branch: 'trunk',
      detached: false,
      ahead: 0,
      behind: 0,
      head: null,
      dirty: false,
      changedCount: 0,
      remotes: [],
      sshAllowed: process.env.IS_DESKTOP_INSTALL === 'true',
    });
  });

  it('turns a git failure on a repository into GIT_UNAVAILABLE, not a bare git error', async () => {
    // What a corrupt index looks like: rev-parse answers, `status` exits 128.
    const failing: GitRunner = (directory, args) =>
      args[0] === 'status'
        ? Promise.reject(new GitCommandError('status --porcelain=v1', 128, 'fatal: index file corrupt\n'))
        : runGit(directory, args);
    const underTest = new WorkspaceGitReader({ run: failing, ttlMs: 0 });

    const error = await underTest.info(repo).catch((err) => err);

    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
    expect((error as WorkspaceError).message).toContain(repo);
    // git's own first line of stderr travels as `details`.
    expect((error as WorkspaceError).details).toContain('fatal: index file corrupt');
  });

  it('turns a failing branch list into GIT_UNAVAILABLE too', async () => {
    const failing: GitRunner = (directory, args) =>
      args[0] === 'for-each-ref'
        ? Promise.reject(new GitCommandError('for-each-ref', 128, 'fatal: bad object refs/heads/main\n'))
        : runGit(directory, args);
    const underTest = new WorkspaceGitReader({ run: failing, ttlMs: 0 });

    const error = await underTest.branches(repo).catch((err) => err);

    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
    expect((error as WorkspaceError).details).toContain('fatal: bad object');
  });

  it('leaves an error that is not a git failure alone, so a bug stays a bug', async () => {
    const broken: GitRunner = (directory, args) =>
      ['status', 'for-each-ref'].includes(args[0])
        ? Promise.reject(new TypeError('this is a bug in the reader'))
        : runGit(directory, args);
    const underTest = new WorkspaceGitReader({ run: broken, ttlMs: 0 });

    await expect(underTest.info(repo)).rejects.toBeInstanceOf(TypeError);
    await expect(underTest.branches(repo)).rejects.toBeInstanceOf(TypeError);
  });

  it('reports GIT_UNAVAILABLE for a real repository whose git status fails (a damaged index)', async () => {
    // No mock: git itself exits 128 for `status` while `rev-parse` answers.
    const error = await reader()
      .info(corruptRepo)
      .catch((err) => err);

    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
    expect((error as WorkspaceError).details).toContain('index file');

    // The same repository still lists its branches: `status` is the only call
    // that fails, and a branch list does not need it.
    await expect(reader().branches(corruptRepo)).resolves.toMatchObject({ current: 'main' });
  });

  it('lists the branches of a detached HEAD with no current branch', async () => {
    const list = await reader().branches(detachedRepo);

    // `symbolic-ref --short -q HEAD` exits 1 when HEAD is detached; that is not
    // a failure, it is the answer "no branch".
    expect(list.__typename).toBe('ReactoryGitBranchList');
    expect(list.current).toBeNull();
    expect(list.local).toHaveLength(1);
    expect(list.local[0]).toMatchObject({
      name: 'main',
      isCurrent: false,
      isRemote: false,
      remote: null,
      ahead: 0,
      behind: 0,
    });
    expect(list.local[0].head).toMatch(/^[0-9a-f]{7,}$/);
    expect(list.remote).toEqual([]);
  });

  it('caps the cache at its entry limit, so the oldest reading is read again', async () => {
    const calls: string[][] = [];
    const counting: GitRunner = (directory, args) => {
      calls.push(args);
      return runGit(directory, args);
    };
    // Four entries: a repository costs two (its root, and its reading), so two
    // repositories fit and the third read pushes the first one out.
    const underTest = new WorkspaceGitReader({ run: counting, ttlMs: 30_000, limit: 4 });

    await underTest.info(firstRepo);
    await underTest.info(secondRepo);
    await underTest.info(repo);
    const afterThree = calls.length;

    // The bound evicted the first repository's root and reading, so it is read again.
    await underTest.info(firstRepo);
    expect(calls.length).toBeGreaterThan(afterThree);

    // The reading that is still cached costs nothing.
    const beforeRepeat = calls.length;
    await underTest.info(repo);
    expect(calls.length).toBe(beforeRepeat);
  });

  it('reports GIT_UNAVAILABLE rather than "not a repository" when git is missing', async () => {
    const saved = process.env.PATH;
    process.env.PATH = '/nonexistent-react-test-bin';
    try {
      const error = await reader()
        .info(repo)
        .catch((err) => err);

      expect(error).toBeInstanceOf(WorkspaceError);
      expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
    } finally {
      process.env.PATH = saved;
    }
  });
});
