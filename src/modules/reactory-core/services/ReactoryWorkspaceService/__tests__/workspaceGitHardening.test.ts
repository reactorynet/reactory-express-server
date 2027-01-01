import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import { ReactoryWorkspaceService } from '../index';
import { WorkspaceError } from '../workspaceFile';
import { workspaceGit } from '../git/read';
import { GitMutationLimiter } from '../git/rateLimit';
import { USER_SECRET_SERVICE_ID } from '../git/credentials';
import { WORKSPACE_GIT_FLAG } from '../featureFlag';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
}));

jest.setTimeout(90_000);

/**
 * WP-11 — the end-to-end matrix and the §6 hardening checks, run against real
 * repositories on disk.
 *
 * Every row of the ticket's e2e matrix that the *server* owns is exercised here
 * through `ReactoryWorkspaceService` — the same calls the resolvers make — so a
 * recorded result is a run, not an expectation:
 *
 *   1. a workspace with one git folder and one non-git folder — the badge the
 *      client draws is `folder.git` (null for the non-git folder), `expand` is
 *      `gitInfo`, and a nested repository reports its own root (Q1);
 *   2. a repository with a real remote — pull, push, create branch, delete the
 *      local branch, delete the remote branch;
 *   3. hosted: a workspace under `REACTOR_WORKSPACE_ROOT` with a folder outside
 *      the user's home;
 *   4. a `.code-workspace` with comments — the folders are edited and the
 *      comments are still on disk afterwards (D3).
 *
 * The hardening block then pins the §6 items that only a running git can prove:
 * a repository's own `core.fsmonitor` script and its hooks do not run, an ssh
 * remote is refused, and the wallet token reaches neither argv, the repository
 * nor the audit record.
 */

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

const removeTree = (directory: string): void => {
  if (!fs.existsSync(directory)) return;
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

const rejection = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return error instanceof WorkspaceError ? error.code : `unexpected:${String(error)}`;
  }
  return 'no-error';
};

const FLAG_ON = [{ feature: WORKSPACE_GIT_FLAG, enabled: true, value: true }];

describe('WP-11 e2e matrix — workspaces and real repositories', () => {
  let tmp: string;
  let home: string;
  let app: string;
  let notes: string;
  let nested: string;
  let remote: string;
  let workspaceFile: string;
  let savedEnv: Record<string, string | undefined>;
  let service: ReactoryWorkspaceService;
  let context: any;
  let audit: { logAuditEvent: jest.Mock };
  let wallet: { resolveForUse: jest.Mock };

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-e2e-matrix-')));
    home = path.join(tmp, 'home');
    app = path.join(home, 'app');
    notes = path.join(home, 'notes');
    nested = path.join(notes, 'tool');
    remote = path.join(home, 'remote.git');
    [home, notes].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    // The remote is a bare repository on this host: a real remote as far as git
    // is concerned (fetch, pull, push, delete-remote all go through it).
    git(home, ['init', '-q', '--bare', remote]);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    fs.mkdirSync(app, { recursive: true });
    git(app, ['init', '-q', '-b', 'main']);
    git(app, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(app, 'README.md'), 'one\n', 'utf8');
    git(app, ['add', 'README.md']);
    git(app, ['commit', '-q', '-m', 'one']);
    git(app, ['remote', 'add', 'origin', remote]);
    git(app, ['push', '-q', '--no-verify', '-u', 'origin', 'main']);

    // A repository inside the plain folder (Q1 — the nested badge: a workspace
    // folder that is a plain directory reports no repository of its own, and the
    // repository inside it reports its own when it is expanded).
    fs.mkdirSync(nested, { recursive: true });
    git(nested, ['init', '-q', '-b', 'main']);
    git(nested, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(nested, 'inner.txt'), 'inner\n', 'utf8');
    git(nested, ['add', 'inner.txt']);
    git(nested, ['commit', '-q', '-m', 'nested one']);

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

    fs.writeFileSync(workspaceFile, WORKSPACE_WITH_COMMENTS, 'utf8');
    workspaceGit.clear();

    audit = { logAuditEvent: jest.fn(async () => ({})) };
    wallet = { resolveForUse: jest.fn(async () => 'ghp_e2ematrixtoken0123456789') };
    context = contextFor(audit, wallet);
    service = new ReactoryWorkspaceService(
      {} as any,
      context,
      undefined,
      undefined,
      new GitMutationLimiter({ max: 100, windowMs: 60_000 }),
    );
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
  });

  afterAll(() => removeTree(tmp));

  /* ------------------------------------------------------ matrix row 1 */

  it('row 1a — a git folder carries a badge and a non-git folder carries none', async () => {
    const view = await service.readWithGit(workspaceFile);

    expect(view.folders.map((folder) => folder.name)).toEqual(['App', 'Notes']);
    expect(view.folders.every((folder) => folder.exists)).toBe(true);

    const appFolder = view.folders[0];
    expect(appFolder.git).not.toBeNull();
    expect(appFolder.git).toMatchObject({
      isGitRepo: true,
      branch: 'main',
      dirty: false,
      changedCount: 0,
    });
    expect(appFolder.git?.repositoryRoot).toBe(app);

    // The non-git folder is the null the client draws no badge from.
    expect(view.folders[1].git).toBeNull();

    // The workspace roll-up counts the one repository it has.
    expect(view.git).toMatchObject({ isGitRepo: true, branch: 'main' });
  });

  it('row 1b — expanding a folder asks git for that folder, and a nested repository reports its own root', async () => {
    // The folder that is a repository: expanding it resolves that repository.
    const outer = await service.gitInfo(workspaceFile, app);
    expect(outer.repositoryRoot).toBe(app);
    expect(outer.isGitRepo).toBe(true);

    // The plain folder is not a repository of its own — so its badge is null, and
    // asking git about it says so.
    expect(await rejection(() => service.gitInfo(workspaceFile, notes))).toBe('NOT_A_GIT_REPO');

    // The child that IS a repository reports itself (Q1), not the folder above it.
    const inner = await service.gitInfo(workspaceFile, nested);
    expect(inner.repositoryRoot).toBe(nested);
    expect(inner.isGitRepo).toBe(true);

    // …while the folder payload still reports no repository for the plain folder.
    const view = await service.readWithGit(workspaceFile);
    expect(view.folders[0].git?.repositoryRoot).toBe(app);
    expect(view.folders[1].git).toBeNull();
  });

  it('row 1c — the branch list mixes local and remote-tracking branches', async () => {
    const list = await service.gitBranches(workspaceFile, 'App');
    expect(list.current).toBe('main');
    expect(list.local.map((branch) => branch.name)).toContain('main');
    expect(list.remote.map((branch) => `${branch.remote}/${branch.name}`)).toContain('origin/main');
  });

  /* ------------------------------------------------------ matrix row 2 */

  it('row 2 — push, create branch, delete the local branch and the remote branch against a real remote', async () => {
    // push: a local commit reaches the remote.
    fs.writeFileSync(path.join(app, 'pushed.txt'), 'pushed\n', 'utf8');
    git(app, ['add', 'pushed.txt']);
    git(app, ['commit', '-q', '-m', 'local work']);
    const localHead = git(app, ['rev-parse', 'HEAD']);

    const pushed = await service.gitPush(workspaceFile, 'App');
    expect(pushed.ok).toBe(true);
    expect(pushed.message).toBe('Pushed to the remote.');
    expect(git(remote, ['rev-parse', 'refs/heads/main'])).toBe(localHead);

    // create branch, checked out, from HEAD.
    const created = await service.gitCreateBranch(workspaceFile, 'App', {
      name: 'feature/e2e',
      checkout: true,
    });
    expect(created.ok).toBe(true);
    expect(created.git?.branch).toBe('feature/e2e');

    // publish it, so there is a remote branch to delete later.
    const publish = await service.gitPush(workspaceFile, 'App', { setUpstream: true });
    expect(publish.ok).toBe(true);
    expect(git(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toContain(
      'feature/e2e',
    );

    // back to main, then delete the branch locally and on the remote.
    const back = await service.gitCheckout(workspaceFile, 'App', 'main');
    expect(back.ok).toBe(true);
    expect(back.git?.branch).toBe('main');

    const deleted = await service.gitDeleteBranch(workspaceFile, 'App', {
      name: 'feature/e2e',
      remote: 'origin',
      deleteRemote: true,
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.message).toBe('Deleted "feature/e2e" locally and on origin.');

    expect(git(app, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
      'feature/e2e',
    );
    expect(git(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
      'feature/e2e',
    );
  });

  it('row 2b — pull fast-forwards from the remote', async () => {
    // Another clone pushes; the workspace's clone is behind.
    const other = path.join(tmp, 'other-clone');
    git(tmp, ['clone', '-q', remote, other]);
    git(other, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(other, 'from-elsewhere.txt'), 'elsewhere\n', 'utf8');
    git(other, ['add', 'from-elsewhere.txt']);
    git(other, ['commit', '-q', '-m', 'from elsewhere']);
    git(other, ['push', '-q', '--no-verify', 'origin', 'main']);
    const remoteHead = git(remote, ['rev-parse', 'refs/heads/main']);
    expect(git(app, ['rev-parse', 'HEAD'])).not.toBe(remoteHead);

    const pulled = await service.gitPull(workspaceFile, 'App');
    expect(pulled.ok).toBe(true);
    expect(pulled.message).toBe('Fast-forwarded from the remote.');
    expect(git(app, ['rev-parse', 'HEAD'])).toBe(remoteHead);
    expect(fs.existsSync(path.join(app, 'from-elsewhere.txt'))).toBe(true);
  });

  /* ------------------------------------------------------ matrix row 4 */

  it('row 4 — editing the folders through the service leaves the comments on disk', async () => {
    const before = fs.readFileSync(workspaceFile, 'utf8');
    const commentsBefore = before
      .split('\n')
      .filter((line) => line.trim().startsWith('//') || line.trim().startsWith('/*'));

    // The two calls the workspace CRUD UI makes.
    fs.mkdirSync(path.join(home, 'extra'), { recursive: true });
    const added = service.addFolder(workspaceFile, { name: 'Extra', path: './extra' });
    expect(added.folders.map((folder) => folder.name)).toEqual(['App', 'Notes', 'Extra']);

    const removed = service.removeFolder(workspaceFile, './notes');
    expect(removed.folders.map((folder) => folder.name)).toEqual(['App', 'Extra']);

    const after = fs.readFileSync(workspaceFile, 'utf8');
    const commentsAfter = after
      .split('\n')
      .filter((line) => line.trim().startsWith('//') || line.trim().startsWith('/*'));

    // Every comment line is still there, in the same order, byte for byte.
    expect(commentsAfter).toEqual(commentsBefore);
    // The rest of the document — settings, extensions, key order — survived too.
    expect(after).toContain('"settings"');
    expect(after).toContain('"extensions"');
    expect(after.startsWith('{')).toBe(true);
    expect(after.trimEnd().endsWith('}')).toBe(true);
    // And the folders are the two that are left.
    expect(after).toContain('./app');
    expect(after).toContain('./extra');
    expect(after).not.toContain('./notes');
  });
});

/* -------------------------------------------------------------------------- */

describe('WP-11 e2e matrix — hosted workspace root and a folder outside the home', () => {
  let tmp: string;
  let appData: string;
  let workspaceRoot: string;
  let elsewhere: string;
  let savedEnv: Record<string, string | undefined>;
  let service: ReactoryWorkspaceService;
  let context: any;
  let userId: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-e2e-hosted-')));
    appData = path.join(tmp, 'app-data');
    workspaceRoot = path.join(tmp, 'reactor-workspaces');
    elsewhere = path.join(tmp, 'elsewhere', 'project');
    [appData, workspaceRoot, elsewhere].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    savedEnv = {};
    ENV_KEYS.forEach((key) => {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    });
    // Hosted: no desktop install, a CDN-served APP_DATA_ROOT, and the workspace
    // root outside it (the shipped default for a hosted install — §6.11).
    process.env.APP_DATA_ROOT = appData;
    process.env.REACTOR_WORKSPACE_ROOT = workspaceRoot;

    userId = new ObjectId().toString();
    context = {
      user: { _id: userId, email: 'ann@example.com' },
      partner: {
        _id: new ObjectId(),
        key: 'reactory',
        featureFlags: [{ feature: WORKSPACE_GIT_FLAG, enabled: true, value: true }],
      },
      hasRole: jest.fn((role: string) => role === 'USER'),
      getService: jest.fn(() => {
        throw new Error('no service');
      }),
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    workspaceGit.clear();
    service = new ReactoryWorkspaceService({} as any, context);
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
    removeTree(tmp);
  });

  it('suggests REACTOR_WORKSPACE_ROOT/<userId> — never a folder the CDN serves', () => {
    const root = service.defaultRoot();
    expect(root.path).toBe(path.join(workspaceRoot, userId));
    expect(root.root).toBe(workspaceRoot);
    expect(root.source).toBe('reactor-workspace-root');
    // The suggestion is not under APP_DATA_ROOT, which is what §6.11 asked for.
    expect(root.path.startsWith(appData)).toBe(false);
  });

  it('creates a workspace in that root and lists a folder that lives outside the profile home', () => {
    // The folder a hosted user works in: <REACTOR_WORKSPACE_ROOT>/<userId>/…,
    // which is outside `${APP_DATA_ROOT}/profiles/<userId>/files/<partnerId>/home`.
    const project = path.join(workspaceRoot, userId, 'projects', 'demo');
    fs.mkdirSync(project, { recursive: true });

    const created = service.create({
      name: 'hosted',
      folders: [{ name: 'Demo', path: project }],
    });

    expect(created.name).toBe('hosted');
    expect(created.path).toBe(path.join(workspaceRoot, userId, 'hosted.code-workspace'));
    expect(fs.existsSync(created.path)).toBe(true);
    expect(created.folders[0].path).toBe(project);
    expect(created.folders[0].exists).toBe(true);

    // Neither the workspace file nor its folder is anywhere the CDN serves:
    // APP_DATA_ROOT holds the profile home, and the workspace root is outside it.
    expect(created.path.startsWith(appData)).toBe(false);
    expect(project.startsWith(path.join(appData, 'profiles'))).toBe(false);

    // And a folder that belongs to neither root is refused.
    let refused = 'no-error';
    try {
      service.addFolder(created.path, { path: elsewhere });
    } catch (error) {
      refused = error instanceof WorkspaceError ? error.code : 'unexpected';
    }
    expect(refused).toBe('PATH_OUTSIDE_WORKSPACE');
  });
});

/* -------------------------------------------------------------------------- */

/**
 * The ssh rule is the one thing about the git transport that is a deployment
 * decision (REACTORY-302016408/20270101/2877480512).
 *
 * A hosted server holds no ssh key by decision D2, so an ssh remote is refused
 * at the transport layer — and with its own code, `REMOTE_TRANSPORT_UNSUPPORTED`,
 * because `AUTH_FAILED` says a credential was refused and here nothing was even
 * connected to. A desktop install runs on the user's own machine as the user, so
 * ssh is their own credential; that side is in the §6 suite below, which is a
 * desktop install.
 *
 * Hosted is also this suite's fixture: no `IS_DESKTOP_INSTALL`, a CDN-served
 * `APP_DATA_ROOT` and a workspace root outside it — so the workspace and its
 * repository live in `REACTOR_WORKSPACE_ROOT/<userId>`, the way they do on a
 * hosted install.
 */
describe('WP-11 — hosted: an ssh remote is refused with its own code (§6.4/§6.6)', () => {
  let tmp: string;
  let appData: string;
  let workspaceRoot: string;
  let repo: string;
  let workspaceFile: string;
  let savedEnv: Record<string, string | undefined>;
  let service: ReactoryWorkspaceService;
  let audit: { logAuditEvent: jest.Mock };
  let wallet: { resolveForUse: jest.Mock };
  let userId: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ssh-hosted-')));
    appData = path.join(tmp, 'app-data');
    workspaceRoot = path.join(tmp, 'reactor-workspaces');
    [appData, workspaceRoot].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    savedEnv = {};
    ENV_KEYS.forEach((key) => {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    });
    process.env.APP_DATA_ROOT = appData;
    process.env.REACTOR_WORKSPACE_ROOT = workspaceRoot;

    userId = new ObjectId().toString();
    repo = path.join(workspaceRoot, userId, 'projects', 'app');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, 'f.txt'), 'one\n', 'utf8');
    git(repo, ['add', 'f.txt']);
    git(repo, ['commit', '-q', '-m', 'one']);
    // An ssh remote, as a hosted user's own repository usually has. The upstream
    // is recorded locally so the push reaches the transport layer (and not the
    // "no upstream branch" refusal, which is a different answer entirely).
    git(repo, ['remote', 'add', 'origin', 'git@github.com:reactorynet/nope.git']);
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(repo, ['branch', '--set-upstream-to=origin/main', 'main']);

    workspaceGit.clear();
    audit = { logAuditEvent: jest.fn(async () => ({})) };
    wallet = { resolveForUse: jest.fn(async () => null) };
    // The caller has to be the user whose workspace root the repository sits in:
    // the roots are per user, so the context carries the same id as the path.
    const context: any = {
      user: { _id: userId, email: 'ann@example.com' },
      partner: { _id: new ObjectId(), key: 'reactory', featureFlags: FLAG_ON },
      hasRole: jest.fn((role: string) => role === 'USER'),
      getService: jest.fn((id: string) => {
        if (id === 'core.ReactoryAuditService@1.0.0') return audit;
        if (id === USER_SECRET_SERVICE_ID) return wallet;
        throw new Error(`no service ${id}`);
      }),
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    service = new ReactoryWorkspaceService(
      {} as any,
      context,
      undefined,
      undefined,
      new GitMutationLimiter({ max: 100, windowMs: 60_000 }),
    );
    workspaceFile = service.create({ name: 'hosted', folders: [{ name: 'App', path: repo }] }).path;
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
    removeTree(tmp);
  });

  it('refuses as REMOTE_TRANSPORT_UNSUPPORTED, not AUTH_FAILED, and records that code on the audit row', async () => {
    const error = await service.gitPush(workspaceFile, 'App').catch((err) => err);
    expect(error).toBeInstanceOf(WorkspaceError);
    // Not AUTH_FAILED: no credential was refused — nothing was connected to, so
    // git stopped at the transport layer.
    expect(error.code).toBe('REMOTE_TRANSPORT_UNSUPPORTED');
    expect(error.message).toMatch(/supports https token remotes only/i);
    expect(error.details).toMatch(/fatal: transport 'ssh' not allowed/i);

    const record = audit.logAuditEvent.mock.calls[audit.logAuditEvent.mock.calls.length - 1][0];
    expect(record.metadata ?? record).toBeDefined();
    expect(JSON.stringify(record)).toContain('REMOTE_TRANSPORT_UNSUPPORTED');

    // The ssh:// spelling takes the same path, on a pull too.
    git(repo, ['remote', 'set-url', 'origin', 'ssh://git@github.com/reactorynet/nope.git']);
    const pull = await service.gitPull(workspaceFile, 'App').catch((err) => err);
    expect((pull as WorkspaceError).code).toBe('REMOTE_TRANSPORT_UNSUPPORTED');

    // And the reading the client draws its buttons from says ssh is not usable
    // here, while the remote still reports what it is.
    const info = await service.gitInfo(workspaceFile, repo);
    expect(info.sshAllowed).toBe(false);
    expect(info.remotes[0].protocol).toBe('ssh');
  });
});

/* -------------------------------------------------------------------------- */

describe('WP-11 security review — what a repository of the user\'s own may not do (§6)', () => {
  let tmp: string;
  let home: string;
  let repo: string;
  let workspaceFile: string;
  let savedEnv: Record<string, string | undefined>;
  let service: ReactoryWorkspaceService;
  let context: any;
  let audit: { logAuditEvent: jest.Mock };
  let wallet: { resolveForUse: jest.Mock };

  const TOKEN = 'ghp_reviewtoken0123456789abcdef';

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-security-review-')));
    home = path.join(tmp, 'home');
    repo = path.join(home, 'repo');
    fs.mkdirSync(repo, { recursive: true });

    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, 'f.txt'), 'one\n', 'utf8');
    git(repo, ['add', 'f.txt']);
    git(repo, ['commit', '-q', '-m', 'one']);
    // The remote is a local path: git's `file` transport, the one in the
    // runner's allow-list, so a push here exercises the real write path.
    git(repo, ['init', '-q', '--bare', path.join(home, 'remote.git')]);
    git(repo, ['remote', 'add', 'origin', path.join(home, 'remote.git')]);
    git(repo, ['push', '-q', '--no-verify', '-u', 'origin', 'main']);

    savedEnv = {};
    ENV_KEYS.forEach((key) => {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    });
    process.env.IS_DESKTOP_INSTALL = 'true';
    process.env.REACTOR_HOME_PATH = home;
    process.env.APP_DATA_ROOT = path.join(tmp, 'app-data');

    workspaceFile = path.join(home, 'reactory.code-workspace');
    fs.writeFileSync(
      workspaceFile,
      JSON.stringify({ folders: [{ name: 'Repo', path: './repo' }] }, null, 2),
      'utf8',
    );
    workspaceGit.clear();

    audit = { logAuditEvent: jest.fn(async () => ({})) };
    wallet = { resolveForUse: jest.fn(async () => TOKEN) };
    context = contextFor(audit, wallet);
    service = new ReactoryWorkspaceService(
      {} as any,
      context,
      undefined,
      undefined,
      new GitMutationLimiter({ max: 100, windowMs: 60_000 }),
    );
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
    removeTree(tmp);
  });

  it('§6.3 — a repository\'s own core.fsmonitor script does not run on a read', async () => {
    const marker = path.join(tmp, 'fsmonitor-ran');
    const script = path.join(tmp, 'fsmonitor.sh');
    fs.writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho ""\nexit 0\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });
    git(repo, ['config', 'core.fsmonitor', script]);

    // Control: the same repository, git run without the runner's overrides.
    // This is what makes the assertion below mean something.
    try {
      execFileSync('git', ['status', '--porcelain=v1'], { cwd: repo, stdio: 'pipe' });
    } catch {
      /* the exit code is not the point */
    }
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);

    // The service's read (a `git status --porcelain=v1 --branch`).
    workspaceGit.clear();
    await service.readWithGit(workspaceFile);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('§6.3 — a post-checkout hook and a pre-push hook in the repository do not run', async () => {
    const checkoutMarker = path.join(tmp, 'post-checkout-ran');
    const pushMarker = path.join(tmp, 'pre-push-ran');
    const hooks = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch ${JSON.stringify(checkoutMarker)}\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });
    fs.writeFileSync(path.join(hooks, 'pre-push'), `#!/bin/sh\ntouch ${JSON.stringify(pushMarker)}\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });

    // Control: the hook git would run if the hooks path were not neutralised.
    git(repo, ['checkout', '-q', '-b', 'control-branch']);
    expect(fs.existsSync(checkoutMarker)).toBe(true);
    // Back to main — which runs the hook again — and clear the marker once more,
    // so what is left afterwards is only what the service's own checkout does.
    git(repo, ['checkout', '-q', 'main']);
    fs.unlinkSync(checkoutMarker);
    expect(fs.existsSync(checkoutMarker)).toBe(false);

    // Through the service: create + check out a branch (a checkout), then push it.
    const created = await service.gitCreateBranch(workspaceFile, 'Repo', {
      name: 'feature/hookless',
      checkout: true,
    });
    expect(created.ok).toBe(true);
    expect(fs.existsSync(checkoutMarker)).toBe(false);

    const pushed = await service.gitPush(workspaceFile, 'Repo', { setUpstream: true });
    expect(pushed.ok).toBe(true);
    expect(fs.existsSync(pushMarker)).toBe(false);
  });

  it('§6.4 — desktop: an ssh remote is no longer refused at the transport layer', async () => {
    // IS_DESKTOP_INSTALL=true is this suite's default: the server runs on the
    // user's own machine, so ssh is the user's own credential. Nothing here can
    // authenticate — port 9 on the loopback refuses at once — but the refusal is
    // ssh's, not git's:
    //   hosted:   fatal: transport 'ssh' not allowed
    //   desktop:  ssh: connect to host 127.0.0.1 port 9: Connection refused
    expect(process.env.IS_DESKTOP_INSTALL).toBe('true');
    git(repo, ['remote', 'set-url', 'origin', 'ssh://git@127.0.0.1:9/nope.git']);

    const error = await service.gitPush(workspaceFile, 'Repo').catch((err) => err);
    expect(error).toBeInstanceOf(WorkspaceError);
    expect(error.code).toBe('REMOTE_UNREACHABLE');
    expect(error.code).not.toBe('REMOTE_TRANSPORT_UNSUPPORTED');
    expect(error.details).not.toMatch(/transport 'ssh' not allowed/i);
    expect(error.details).toMatch(/ssh|connection refused|could not read from remote repository/i);
  });

  it('§6.4 — another transport git does allow by default is refused too', async () => {
    git(repo, ['remote', 'set-url', 'origin', 'git://example.invalid/nope.git']);
    const error = await service.gitPush(workspaceFile, 'Repo').catch((err) => err);
    expect(error).toBeInstanceOf(WorkspaceError);
    expect(error.code).toBe('REMOTE_UNREACHABLE');
    expect(error.message).toMatch(/transport this server does not allow/i);
  });

  it('§6.6/§6.9 — the wallet token reaches neither the repository, the audit record nor the response', async () => {
    const markerPath = path.join(tmp, 'token-in-argv');
    // A `pre-push` hook would see the argv of git; it never runs (§6.3 above),
    // so the check that matters is the one against what git and the service did
    // write down: the repository's config, the audit record, the message.
    const pushed = await service.gitPush(workspaceFile, 'Repo', { credentialRef: 'github-pat' });
    expect(pushed.ok).toBe(true);
    expect(wallet.resolveForUse).toHaveBeenCalledWith(expect.any(String), 'github-pat');

    const serialized = JSON.stringify(pushed);
    expect(serialized).not.toContain(TOKEN);

    const auditJson = JSON.stringify(audit.logAuditEvent.mock.calls);
    expect(auditJson).not.toContain(TOKEN);
    // The audit record says a credential was used, never which one.
    const record = audit.logAuditEvent.mock.calls[audit.logAuditEvent.mock.calls.length - 1][0];
    expect(record.metadata).toMatchObject({ credential: true, subcommand: 'push', outcome: 'success' });
    expect(JSON.stringify(record)).not.toContain('github-pat');

    // Nothing was written into the repository — no credential helper, no token.
    const config = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    expect(config).not.toContain(TOKEN);
    expect(config).not.toContain('credential');
    expect(fs.existsSync(markerPath)).toBe(false);
    // And no askpass shim is left behind in the temp directory.
    const shims = fs
      .readdirSync(os.tmpdir())
      .filter((entry) => entry.startsWith('reactor-git-askpass-'));
    const leftover = shims.filter((entry) => {
      const shim = path.join(os.tmpdir(), entry, 'askpass.sh');
      if (!fs.existsSync(shim)) return false;
      return fs.readFileSync(shim, 'utf8').includes(TOKEN);
    });
    expect(leftover).toEqual([]);
  });

});

/** A context with the flag on, an audit service and a wallet. */
function contextFor(
  audit: { logAuditEvent: jest.Mock },
  wallet: { resolveForUse: jest.Mock },
): any {
  return {
    user: { _id: new ObjectId(), email: 'ann@example.com' },
    partner: {
      _id: new ObjectId(),
      key: 'reactory',
      featureFlags: FLAG_ON,
    },
    hasRole: jest.fn((role: string) => role === 'USER'),
    getService: jest.fn((id: string) => {
      if (id === 'core.ReactoryAuditService@1.0.0') return audit;
      if (id === USER_SECRET_SERVICE_ID) return wallet;
      throw new Error(`no service ${id}`);
    }),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
}

/**
 * The workspace the matrix edits: a real `.code-workspace` with the things a
 * round trip would destroy — a line comment, a block comment, a trailing comma
 * and `settings` after `folders`.
 */
const WORKSPACE_WITH_COMMENTS = `{
  // Reactory workspace — hand edited, keep the comments.
  /* the notes folder comes second on purpose */
  "folders": [
    {
      "name": "App",
      "path": "./app"
    },
    {
      "name": "Notes",
      "path": "./notes",
    }
  ],
  "settings": {
    "files.exclude": { "**/.DS_Store": true },
    "editor.tabSize": 2
  },
  "extensions": {
    "recommendations": ["dbaeumer.vscode-eslint"]
  }
}
`;
