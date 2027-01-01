import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import { ReactoryWorkspaceService } from '../index';
import { WorkspaceError } from '../workspaceFile';
import { WorkspaceGitReader, workspaceGit } from '../git/read';
import { GitCommandError, runGit, type GitRunner } from '../git/runner';
import { WORKSPACE_GIT_FLAG } from '../featureFlag';

// Keep winston out of the temp tree these tests create and delete.
jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
}));

const ENV_KEYS = [
  'APP_DATA_ROOT',
  'IS_DESKTOP_INSTALL',
  'REACTOR_HOME_PATH',
  'REACTOR_DESKTOP_ROOT',
  'REACTOR_WORKSPACE_ROOT',
] as const;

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
  git(directory, ['commit', '-q', '--allow-empty', '-m', `init ${branch}`]);
};

const rejection = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (err) {
    return err instanceof WorkspaceError ? err.code : `unexpected:${String(err)}`;
  }
  return 'no-error';
};

/** WP-11 — the feature sits behind this flag, on for these tests (see featureFlag.ts). */
const ENABLED = [{ feature: WORKSPACE_GIT_FLAG, enabled: true, value: true }];

const makeContext = (roles: string[] = ['USER']): any => ({
  user: { _id: new ObjectId() },
  partner: { _id: new ObjectId(), key: 'reactory', featureFlags: ENABLED },
  hasRole: jest.fn((role: string) => roles.includes(role)),
  log: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

/** Removes a fixture tree depth-first (fs.rmSync post-dates the @types/node here). */
const removeTree = (directory: string): void => {
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

describe('ReactoryWorkspaceService — git read model (WP-04)', () => {
  let tmp: string;
  let home: string;
  let outside: string;
  let appDir: string;
  let plainDir: string;
  let firstRepo: string;
  let secondRepo: string;
  let plainNotRepo: string;
  let outsideRepo: string;
  let brokenRepo: string;
  let workspaceFile: string;
  let context: any;
  let service: ReactoryWorkspaceService;
  let savedEnv: Record<string, string | undefined>;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-service-')));
    home = path.join(tmp, 'home');
    outside = path.join(tmp, 'outside');
    appDir = path.join(home, 'app');
    plainDir = path.join(home, 'plain');
    plainNotRepo = path.join(home, 'notes');
    firstRepo = path.join(plainDir, 'one');
    secondRepo = path.join(plainDir, 'two');
    outsideRepo = path.join(outside, 'elsewhere');
    [home, outside, appDir, plainDir, plainNotRepo].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    // A repository one commit ahead of a token-bearing remote, with a change.
    fs.writeFileSync(path.join(appDir, 'file.txt'), 'one\n', 'utf8');
    git(appDir, ['init', '-q', '-b', 'main']);
    git(appDir, ['config', 'commit.gpgsign', 'false']);
    git(appDir, ['add', 'file.txt']);
    git(appDir, ['commit', '-q', '-m', 'one']);
    git(appDir, ['remote', 'add', 'origin', 'https://ghp_supersecrettoken@github.com/reactory/server.git']);
    git(appDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(appDir, ['branch', '--set-upstream-to=origin/main', 'main']);
    git(appDir, ['commit', '-q', '--allow-empty', '-m', 'two']);
    git(appDir, ['branch', 'feature']);
    git(appDir, ['update-ref', 'refs/remotes/origin/feature', 'HEAD']);
    fs.writeFileSync(path.join(appDir, 'file.txt'), 'changed\n', 'utf8');

    // Two repositories inside one plain directory (Q1).
    initRepo(firstRepo, 'one-branch');
    initRepo(secondRepo, 'two-branch');

    // A repository the workspace does not list, and the user may not reach.
    initRepo(outsideRepo, 'secret-branch');

    // A repository git itself refuses: a damaged index makes `status` exit 128
    // while `rev-parse` still answers. This is the reviewer's reproduction.
    brokenRepo = path.join(home, 'broken');
    initRepo(brokenRepo, 'main');
    fs.writeFileSync(path.join(brokenRepo, '.git', 'index'), 'garbage', 'utf8');

    workspaceFile = path.join(home, 'reactory.code-workspace');
  });

  beforeEach(() => {
    savedEnv = {};
    ENV_KEYS.forEach((key) => {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    });
    process.env.IS_DESKTOP_INSTALL = 'true';
    process.env.REACTOR_HOME_PATH = home;
    process.env.APP_DATA_ROOT = path.join(tmp, 'app-data');

    fs.writeFileSync(
      workspaceFile,
      JSON.stringify(
        {
          folders: [
            { name: 'App', path: './app' },
            { name: 'Plain', path: './plain' },
            { name: 'Notes', path: './notes' },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    // The reader cache is shared by every service instance: start each test cold.
    workspaceGit.clear();

    context = makeContext();
    service = new ReactoryWorkspaceService({} as any, context);
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
  });

  afterAll(() => removeTree(tmp));

  /* -------------------------------------------------- acceptance criterion 1 */

  describe('readWithGit', () => {
    it('fills in the repository for a folder that is one, and leaves the others null', async () => {
      const view = await service.readWithGit(workspaceFile);
      const byName = Object.fromEntries(view.folders.map((folder) => [folder.name, folder]));

      expect(byName.App.git).toMatchObject({
        __typename: 'ReactoryWorkspaceGitInfo',
        repositoryRoot: appDir,
        isGitRepo: true,
        branch: 'main',
        detached: false,
        ahead: 1,
        behind: 0,
        dirty: true,
        changedCount: 1,
      });
      expect(byName.App.git?.head).toMatch(/^[0-9a-f]{7,}$/);
      expect(byName.App.git?.remotes).toEqual([
        { name: 'origin', webUrl: 'https://github.com/reactory/server', protocol: 'https' },
      ]);
      // This suite is a desktop install, so ssh is a transport it may use.
      expect(byName.App.git?.sshAllowed).toBe(true);

      // A plain directory containing repositories is not itself a repository (Q1).
      expect(byName.Plain.git).toBeNull();
      expect(byName.Notes.git).toBeNull();

      // One repository in the workspace: the roll-up is that repository's state.
      expect(view.git).toMatchObject({ isGitRepo: true, branch: 'main', ahead: 1, dirty: true });
    });

    it('rolls several repositories up into the workspace git', async () => {
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify({
          folders: [
            { name: 'App', path: './app' },
            { name: 'One', path: './plain/one' },
            { name: 'Two', path: './plain/two' },
          ],
        }),
        'utf8',
      );

      const view = await service.readWithGit(workspaceFile);

      expect(view.folders.map((folder) => folder.git?.branch)).toEqual(['main', 'one-branch', 'two-branch']);
      expect(view.git).toMatchObject({
        repositoryRoot: null,
        isGitRepo: true,
        branch: null,
        head: null,
        ahead: 1,
        dirty: true,
        changedCount: 1,
      });
    });

    it('reports no git at all when no folder is a repository', async () => {
      fs.writeFileSync(workspaceFile, JSON.stringify({ folders: [{ name: 'Notes', path: './notes' }] }), 'utf8');

      const view = await service.readWithGit(workspaceFile);

      expect(view.folders[0].git).toBeNull();
      expect(view.git).toBeNull();
    });

    it('never runs git for a folder outside the roots the user may reach', async () => {
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify({ folders: [{ name: 'Elsewhere', path: outsideRepo }] }),
        'utf8',
      );

      const view = await service.readWithGit(workspaceFile);

      expect(view.folders[0].exists).toBe(false);
      expect(view.folders[0].git).toBeNull();
      expect(view.git).toBeNull();
    });
  });

  /* -------------------------------------------------- acceptance criterion 3 */

  describe('gitInfo (nested repositories, Q1)', () => {
    it('resolves the repository root for a path inside a workspace folder', async () => {
      const [first, second] = await Promise.all([
        service.gitInfo(workspaceFile, path.join(plainDir, 'one')),
        service.gitInfo(workspaceFile, path.join(plainDir, 'two')),
      ]);

      expect(first.repositoryRoot).toBe(firstRepo);
      expect(first.branch).toBe('one-branch');
      expect(second.repositoryRoot).toBe(secondRepo);
      expect(second.branch).toBe('two-branch');
    });

    it('accepts a workspace-relative path as well as an absolute one', async () => {
      const info = await service.gitInfo(workspaceFile, './plain/one');

      expect(info.repositoryRoot).toBe(firstRepo);
      expect(info.branch).toBe('one-branch');
    });

    it('refuses a plain directory that is not inside a repository', async () => {
      expect(await rejection(() => service.gitInfo(workspaceFile, plainDir))).toBe('NOT_A_GIT_REPO');
      expect(await rejection(() => service.gitInfo(workspaceFile, plainNotRepo))).toBe('NOT_A_GIT_REPO');
    });

    it('refuses a path that is not a folder on disk', async () => {
      expect(await rejection(() => service.gitInfo(workspaceFile, path.join(plainDir, 'nope')))).toBe('FOLDER_MISSING');
    });

    it('refuses a path outside the workspace folders, and a traversal', async () => {
      expect(await rejection(() => service.gitInfo(workspaceFile, outsideRepo))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(await rejection(() => service.gitInfo(workspaceFile, '../outside/elsewhere'))).toBe('INVALID_PATH');
      expect(await rejection(() => service.gitInfo(workspaceFile, ' '))).toBe('INVALID_PATH');
    });

    it('refuses a folder the workspace lists but the user may not reach', async () => {
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify({ folders: [{ name: 'Elsewhere', path: outsideRepo }] }),
        'utf8',
      );

      expect(await rejection(() => service.gitInfo(workspaceFile, outsideRepo))).toBe('PATH_OUTSIDE_WORKSPACE');
    });
  });

  /* -------------------------------------------------- acceptance criterion 2 */

  describe('gitBranches', () => {
    it('lists the current, local and remote-tracking branches', async () => {
      const list = await service.gitBranches(workspaceFile, appDir);

      expect(list.__typename).toBe('ReactoryGitBranchList');
      expect(list.current).toBe('main');
      expect(list.local.map((branch) => branch.name)).toEqual(['feature', 'main']);
      expect(list.local.find((branch) => branch.name === 'main')).toMatchObject({
        isCurrent: true,
        isRemote: false,
        remote: 'origin',
        ahead: 1,
        behind: 0,
      });
      expect(list.remote.map((branch) => branch.name)).toEqual(['feature', 'main']);
      expect(list.remote.every((branch) => branch.isRemote && branch.remote === 'origin')).toBe(true);
      expect(list.local[0].head).toMatch(/^[0-9a-f]{7,}$/);
      expect(list.local[0].lastCommitAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('accepts the folder label the workspace file gives it', async () => {
      const list = await service.gitBranches(workspaceFile, 'App');

      expect(list.current).toBe('main');
    });

    it('resolves a repository nested in a plain folder', async () => {
      const list = await service.gitBranches(workspaceFile, path.join(plainDir, 'two'));

      expect(list.current).toBe('two-branch');
      expect(list.local).toHaveLength(1);
      expect(list.remote).toEqual([]);
    });

    it('refuses a folder that is not a repository, and a missing one', async () => {
      expect(await rejection(() => service.gitBranches(workspaceFile, plainDir))).toBe('NOT_A_GIT_REPO');
      expect(await rejection(() => service.gitBranches(workspaceFile, plainNotRepo))).toBe('NOT_A_GIT_REPO');
      expect(await rejection(() => service.gitBranches(workspaceFile, path.join(appDir, 'nope')))).toBe('FOLDER_MISSING');
      expect(await rejection(() => service.gitBranches(workspaceFile, outsideRepo))).toBe('PATH_OUTSIDE_WORKSPACE');
    });
  });

  /* -------------------------------------------------- acceptance criterion 4 */

  describe('remotes (D2)', () => {
    it('returns the credential-free web URL only for a remote carrying a token', async () => {
      const info = await service.gitInfo(workspaceFile, appDir);

      expect(info.remotes).toEqual([
        { name: 'origin', webUrl: 'https://github.com/reactory/server', protocol: 'https' },
      ]);
      expect(JSON.stringify(info)).not.toContain('ghp_supersecrettoken');
    });

    it('says which transport each remote uses, and whether this deployment may use ssh (desktop)', async () => {
      // The suite is a desktop install (IS_DESKTOP_INSTALL=true): ssh is the
      // user's own credential and the client keeps Pull/Push enabled for it.
      git(appDir, ['remote', 'add', 'ssh-origin', 'git@github.com:reactorynet/repo.git']);

      const info = await service.gitInfo(workspaceFile, appDir);
      const byName = Object.fromEntries(info.remotes.map((remote) => [remote.name, remote]));
      expect(byName.origin.protocol).toBe('https');
      // An scp-like address has no scheme and is still ssh.
      expect(byName['ssh-origin'].protocol).toBe('ssh');
      expect(byName['ssh-origin'].webUrl).toBe('https://github.com/reactorynet/repo');
      expect(info.sshAllowed).toBe(true);
      // Nothing about the address that could be a credential leaves the server.
      expect(JSON.stringify(info)).not.toContain('ghp_supersecrettoken');

      // The same repository read on a hosted server: its path roots are a
      // different fixture, so the hosted side of `sshAllowed` is measured in
      // `workspaceGitHardening.test.ts` and `git/__tests__/read.test.ts` — the
      // protocol a remote reports never depends on the deployment.
    });
  });

  /* -------------------------------------------------- acceptance criterion 5 */

  describe('git unavailable', () => {
    it('degrades to no git on a workspace read, and reports GIT_UNAVAILABLE on the git queries', async () => {
      const savedPath = process.env.PATH;
      process.env.PATH = '/nonexistent-react-test-bin';
      try {
        const view = await service.readWithGit(workspaceFile);
        expect(view.folders.find((folder) => folder.name === 'App')?.git).toBeNull();
        expect(view.git).toBeNull();

        expect(await rejection(() => service.gitInfo(workspaceFile, appDir))).toBe('GIT_UNAVAILABLE');
        expect(await rejection(() => service.gitBranches(workspaceFile, appDir))).toBe('GIT_UNAVAILABLE');
      } finally {
        process.env.PATH = savedPath;
      }
    });
  });

  /* -------------------------------------------------- acceptance criterion 5 */

  describe('a repository git cannot read (a corrupt index, say)', () => {
    /** The workspace as three repositories: one unreadable, two fine. */
    const threeRepos = (): void => {
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify({
          folders: [
            { name: 'App', path: './app' },
            { name: 'One', path: './plain/one' },
            { name: 'Two', path: './plain/two' },
          ],
        }),
        'utf8',
      );
    };

    it('degrades that folder on the workspace read and leaves the rest intact', async () => {
      threeRepos();
      const failing: GitRunner = (directory, args) =>
        args[0] === 'status' && directory === appDir
          ? Promise.reject(new GitCommandError('status --porcelain=v1', 128, 'fatal: index file corrupt\n'))
          : runGit(directory, args);
      const underTest = new ReactoryWorkspaceService(
        {} as any,
        context,
        new WorkspaceGitReader({ run: failing, ttlMs: 0 }),
      );

      // The whole read resolves: one unreadable folder does not fail the workspace.
      const view = await underTest.readWithGit(workspaceFile);
      const byName = Object.fromEntries(view.folders.map((folder) => [folder.name, folder]));

      expect(byName.App.git).toBeNull();
      expect(byName.One.git?.branch).toBe('one-branch');
      expect(byName.Two.git?.branch).toBe('two-branch');
      // The roll-up counts what it could read, and is not null for one bad folder.
      expect(view.git).toMatchObject({ isGitRepo: true, repositoryRoot: null });
    });

    it('answers the git queries with a code instead of rejecting', async () => {
      const failing: GitRunner = (directory, args) =>
        args[0] === 'status' && directory === appDir
          ? Promise.reject(new GitCommandError('status --porcelain=v1', 128, 'fatal: index file corrupt\n'))
          : runGit(directory, args);
      const underTest = new ReactoryWorkspaceService(
        {} as any,
        context,
        new WorkspaceGitReader({ run: failing, ttlMs: 0 }),
      );

      expect(await rejection(() => underTest.gitInfo(workspaceFile, appDir))).toBe('GIT_UNAVAILABLE');
      // Listing branches does not need `status`, so it still answers.
      await expect(underTest.gitBranches(workspaceFile, appDir)).resolves.toMatchObject({ current: 'main' });
    });

    it('answers a branch query with GIT_UNAVAILABLE when the branch list itself fails', async () => {
      const failing: GitRunner = (directory, args) =>
        args[0] === 'for-each-ref'
          ? Promise.reject(new GitCommandError('for-each-ref', 128, 'fatal: bad object\n'))
          : runGit(directory, args);
      const underTest = new ReactoryWorkspaceService(
        {} as any,
        context,
        new WorkspaceGitReader({ run: failing, ttlMs: 0 }),
      );

      expect(await rejection(() => underTest.gitBranches(workspaceFile, appDir))).toBe('GIT_UNAVAILABLE');
    });

    it('reports the refusal with git\'s own reason as details, so the message is actionable', async () => {
      const failing: GitRunner = (directory, args) =>
        args[0] === 'status' && directory === appDir
          ? Promise.reject(new GitCommandError('status --porcelain=v1', 128, 'fatal: index file corrupt\n'))
          : runGit(directory, args);
      const underTest = new ReactoryWorkspaceService(
        {} as any,
        context,
        new WorkspaceGitReader({ run: failing, ttlMs: 0 }),
      );

      const error = await underTest.gitInfo(workspaceFile, appDir).catch((err) => err);

      expect(error).toBeInstanceOf(WorkspaceError);
      expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
      expect((error as WorkspaceError).details).toContain('fatal: index file corrupt');
    });
  });

  it('degrades only the folder whose index is damaged and still answers the git queries with a code', async () => {
    // No mocked runner: a real repository whose own `git status` exits 128.
    fs.writeFileSync(
      workspaceFile,
      JSON.stringify({
        folders: [
          { name: 'App', path: './app' },
          { name: 'Broken', path: './broken' },
        ],
      }),
      'utf8',
    );

    const view = await service.readWithGit(workspaceFile);
    const byName = Object.fromEntries(view.folders.map((folder) => [folder.name, folder]));

    // The workspace opens: the unreadable folder simply carries no git state.
    expect(byName.App.git?.branch).toBe('main');
    expect(byName.Broken.git).toBeNull();
    expect(view.git).toMatchObject({ isGitRepo: true, branch: 'main' });

    // The git queries report a code the client can act on, not a rejected promise.
    expect(await rejection(() => service.gitInfo(workspaceFile, brokenRepo))).toBe('GIT_UNAVAILABLE');
    // Its branches are still listable: only `status` is broken.
    await expect(service.gitBranches(workspaceFile, brokenRepo)).resolves.toMatchObject({ current: 'main' });
  });

  /* -------------------------------------------------- acceptance criterion 6 */

  it('serves a second read inside the TTL from the reader cache', async () => {
    const calls: string[][] = [];
    const counting: GitRunner = (directory, args) => {
      calls.push(args);
      return runGit(directory, args);
    };
    const counted = new ReactoryWorkspaceService(
      {} as any,
      context,
      new WorkspaceGitReader({ run: counting }),
    );

    const first = await counted.readWithGit(workspaceFile);
    const afterFirst = calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    const second = await counted.readWithGit(workspaceFile);

    // Not one git process ran for the second read.
    expect(calls.length).toBe(afterFirst);
    expect(second.folders.map((folder) => folder.git?.branch)).toEqual(
      first.folders.map((folder) => folder.git?.branch),
    );
  });
});
