import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import {
  ReactoryWorkspaceService,
  WORKSPACE_SERVICE_ID,
  WorkspaceError,
} from '../index';
import { workspaceGit } from '../git/read';
import { GitMutationLimiter } from '../git/rateLimit';
import { USER_SECRET_SERVICE_ID } from '../git/credentials';
import { WORKSPACE_GIT_FLAG } from '../featureFlag';

// Keep winston out of the temp tree these tests create and delete.
jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
}));

jest.setTimeout(60_000);

const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';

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

/** `fs.rmSync` post-dates this repository's `@types/node`. */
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

describe('ReactoryWorkspaceService — git mutations (WP-07)', () => {
  let tmp: string;
  let home: string;
  let app: string;
  let remote: string;
  let workspaceFile: string;
  let savedEnv: Record<string, string | undefined>;
  let context: any;
  let audit: { logAuditEvent: jest.Mock };
  let wallet: { resolveForUse: jest.Mock };
  let service: ReactoryWorkspaceService;
  let userId: string;
  let partnerId: string;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-service-write-')));
    home = path.join(tmp, 'home');
    app = path.join(home, 'app');
    remote = path.join(home, 'remote.git');
    [home, app].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    git(home, ['init', '-q', '--bare', remote]);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    git(app, ['init', '-q', '-b', 'main']);
    git(app, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(app, 'file.txt'), 'one\n', 'utf8');
    git(app, ['add', 'file.txt']);
    git(app, ['commit', '-q', '-m', 'one']);
    git(app, ['remote', 'add', 'origin', remote]);
    git(app, ['push', '-q', '--no-verify', '-u', 'origin', 'main']);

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
        { folders: [{ name: 'App', path: './app' }, { name: 'Notes', path: './notes' }] },
        null,
        2,
      ),
      'utf8',
    );
    fs.mkdirSync(path.join(home, 'notes'), { recursive: true });

    workspaceGit.clear();

    userId = new ObjectId().toString();
    partnerId = new ObjectId().toString();
    audit = { logAuditEvent: jest.fn(async () => ({})) };
    wallet = { resolveForUse: jest.fn(async () => 'ghp_wallettoken0123456789') };

    context = {
      user: { _id: userId, email: 'ann@example.com' },
      partner: {
        _id: partnerId,
        key: 'reactory',
        // WP-11 — the whole feature sits behind this flag.
        featureFlags: [{ feature: WORKSPACE_GIT_FLAG, enabled: true, value: true }],
      },
      hasRole: jest.fn((role: string) => role === 'USER'),
      getService: jest.fn((id: string) => {
        if (id === AUDIT_SERVICE_ID) return audit;
        if (id === USER_SECRET_SERVICE_ID) return wallet;
        throw new Error(`no service ${id}`);
      }),
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };

    service = new ReactoryWorkspaceService({} as any, context, undefined, undefined, new GitMutationLimiter({ max: 100, windowMs: 60_000 }));
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
  });

  afterAll(() => removeTree(tmp));

  /* -------------------------------------------------------------------- */

  describe('pull, push and branches through the service', () => {
    it('pushes a commit and answers with the repository as the push left it', async () => {
      git(app, ['commit', '-q', '--allow-empty', '-m', 'work to push']);
      const localHead = git(app, ['rev-parse', 'HEAD']);

      const view = await service.gitPush(workspaceFile, 'App');

      expect(view.__typename).toBe('ReactoryGitOperationSuccess');
      expect(view.ok).toBe(true);
      expect(view.message).toMatch(/Pushed/);
      expect(view.git).toMatchObject({ isGitRepo: true, branch: 'main', ahead: 0 });
      // The answer carries the state *after* the operation: the remote has it.
      expect(git(remote, ['rev-parse', 'refs/heads/main'])).toBe(localHead);
    });

    it('creates, checks out and deletes a branch, each time reporting the branch it left', async () => {
      const created = await service.gitCreateBranch(workspaceFile, 'App', { name: 'feature/one' });
      expect(created.ok).toBe(true);
      expect(created.git?.branch).toBe('main');

      const checkedOut = await service.gitCheckout(workspaceFile, 'App', 'feature/one');
      expect(checkedOut.git?.branch).toBe('feature/one');

      // Back to main first: the branch a checkout has checked out cannot be deleted.
      await service.gitCheckout(workspaceFile, 'App', 'main');
      const deleted = await service.gitDeleteBranch(workspaceFile, 'App', { name: 'feature/one' });
      expect(deleted.ok).toBe(true);
      expect(deleted.git?.branch).toBe('main');
    });

    it('pulls a commit made on the remote', async () => {
      const other = path.join(tmp, 'other-clone');
      git(tmp, ['clone', '-q', remote, other]);
      git(other, ['config', 'commit.gpgsign', 'false']);
      fs.writeFileSync(path.join(other, 'file.txt'), 'two\n', 'utf8');
      git(other, ['commit', '-q', '-am', 'from elsewhere']);
      git(other, ['push', '-q', '--no-verify', 'origin', 'main']);
      const remoteHead = git(other, ['rev-parse', 'HEAD']);

      const view = await service.gitPull(workspaceFile, 'App');

      expect(view.ok).toBe(true);
      expect(view.git?.behind).toBe(0);
      expect(git(app, ['rev-parse', 'HEAD'])).toBe(remoteHead);
    });
  });

  /* -------------------------------------------------------------------- */

  describe('the audit record (§6.9)', () => {
    it('records user, partner, workspace, folder, subcommand, args, outcome and duration', async () => {
      await service.gitCreateBranch(workspaceFile, 'App', { name: 'feature/audited', checkout: true });

      expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
      const record = audit.logAuditEvent.mock.calls[0][0];
      expect(record).toMatchObject({
        action: 'workspace.git.branch-create',
        source: WORKSPACE_SERVICE_ID,
        resourceType: 'ReactoryWorkspace',
        resourceId: workspaceFile,
        user: userId,
        eventType: 'update',
        success: true,
        moduleName: 'reactory-core',
      });
      expect(record.metadata).toMatchObject({
        partner: partnerId,
        workspace: workspaceFile,
        folder: 'App',
        subcommand: 'branch-create',
        args: { name: 'feature/audited', checkout: true, startPoint: null },
        credential: false,
        outcome: 'success',
        code: null,
      });
      expect(typeof record.metadata.durationMs).toBe('number');
      expect(record.metadata.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('records a refusal too, with its code', async () => {
      const code = await rejection(() =>
        service.gitCreateBranch(workspaceFile, 'App', { name: 'not a name' }),
      );

      expect(code).toBe('INVALID_BRANCH_NAME');
      expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
      const record = audit.logAuditEvent.mock.calls[0][0];
      expect(record.success).toBe(false);
      expect(record.errorMessage).toBe('INVALID_BRANCH_NAME');
      expect(record.metadata).toMatchObject({ outcome: 'refused', code: 'INVALID_BRANCH_NAME' });
      // A name that was refused is recorded as refused, not echoed.
      expect(record.metadata.args.name).toBe('<rejected>');
    });

    it('keeps the token, the wallet key, the raw remote URL and the token-shaped argument out of it', async () => {
      const token = 'ghp_auditmustnotsee0123456789';
      wallet.resolveForUse.mockResolvedValue(token);

      await service.gitPush(workspaceFile, 'App', { remote: 'origin', branch: 'main', credentialRef: 'github-pat' });

      const recorded = JSON.stringify(audit.logAuditEvent.mock.calls[0][0]);
      expect(recorded).not.toContain(token);
      // The wallet key is not in the record either: a user may have named a
      // secret with something token-shaped.
      expect(recorded).not.toContain('github-pat');
      // No remote address, local or otherwise.
      expect(recorded).not.toContain(remote);
      expect(recorded).not.toContain('http');
      expect(recorded).toContain('"credential":true');
      expect(wallet.resolveForUse).toHaveBeenCalledWith(userId, 'github-pat');
    });

    it('records a credentialRef that looks like a URL as rejected, never verbatim', async () => {
      const code = await rejection(() =>
        service.gitPush(workspaceFile, 'App', { remote: 'https://ghp_pastedinthewrongplace@github.com/o/r.git' }),
      );

      expect(code).toBe('INVALID_BRANCH_NAME');
      const recorded = JSON.stringify(audit.logAuditEvent.mock.calls[0][0]);
      expect(recorded).not.toContain('ghp_pastedinthewrongplace');
      expect(recorded).toContain('<rejected>');
    });

    it('does not turn a mutation that happened into a failure when the audit record cannot be written', async () => {
      audit.logAuditEvent.mockRejectedValue(new Error('audit store is down'));

      const view = await service.gitCreateBranch(workspaceFile, 'App', { name: 'feature/audit-down' });

      expect(view.ok).toBe(true);
      expect(git(app, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toContain(
        'feature/audit-down',
      );
    });
  });

  /* -------------------------------------------------------------------- */

  describe('the credential (§6.6, D2)', () => {
    it('resolves the wallet key server-side and never puts the token in the answer', async () => {
      const token = 'ghp_responseMustNotCarryThis';
      wallet.resolveForUse.mockResolvedValue(token);

      const view = await service.gitPush(workspaceFile, 'App', { remote: 'origin', branch: 'main', credentialRef: 'github-pat' });

      expect(wallet.resolveForUse).toHaveBeenCalledWith(userId, 'github-pat');
      expect(JSON.stringify(view)).not.toContain(token);
    });

    it('reports a wallet refusal as AUTH_FAILED', async () => {
      wallet.resolveForUse.mockRejectedValue(
        Object.assign(new Error('No secret named "nope" for this user.'), { code: 'NOT_FOUND' }),
      );

      const code = await rejection(() =>
        service.gitPush(workspaceFile, 'App', { remote: 'origin', credentialRef: 'nope' }),
      );

      expect(code).toBe('AUTH_FAILED');
    });

    it('never asks the wallet when no credentialRef was named', async () => {
      await service.gitCreateBranch(workspaceFile, 'App', { name: 'feature/no-credential' });

      expect(wallet.resolveForUse).not.toHaveBeenCalled();
    });
  });

  /* -------------------------------------------------------------------- */

  describe('confinement and ownership (§6.5)', () => {
    it('refuses a workspace that is not the caller\'s, and one that does not exist', async () => {
      const outside = path.join(tmp, 'elsewhere', 'other.code-workspace');
      fs.mkdirSync(path.dirname(outside), { recursive: true });
      fs.writeFileSync(outside, JSON.stringify({ folders: [] }), 'utf8');

      expect(await rejection(() => service.gitPush(outside, 'App'))).toMatch(
        /PATH_OUTSIDE_WORKSPACE|WORKSPACE_NOT_FOUND/,
      );
      expect(await rejection(() => service.gitPush(path.join(home, 'nope.code-workspace'), 'App'))).toBe(
        'WORKSPACE_NOT_FOUND',
      );
    });

    it('refuses a folder the workspace does not list, and one outside the roots the user may reach', async () => {
      expect(await rejection(() => service.gitPush(workspaceFile, '/etc'))).toMatch(
        /PATH_OUTSIDE_WORKSPACE|FOLDER_MISSING/,
      );

      const outsideRepo = path.join(tmp, 'outside-repo');
      fs.mkdirSync(outsideRepo, { recursive: true });
      git(outsideRepo, ['init', '-q', '-b', 'main']);
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify({ folders: [{ name: 'Elsewhere', path: outsideRepo }] }),
        'utf8',
      );

      expect(await rejection(() => service.gitPush(workspaceFile, 'Elsewhere'))).toMatch(
        /PATH_OUTSIDE_WORKSPACE|FOLDER_MISSING/,
      );
    });

    it('refuses a folder that is not a repository', async () => {
      expect(await rejection(() => service.gitPush(workspaceFile, 'Notes'))).toBe('NOT_A_GIT_REPO');
    });

    it('refuses a folder whose repository root is an ancestor outside the workspace — and writes nothing there', async () => {
      // A repository holding the user's whole home: the shape that matters on
      // this platform, where APP_DATA_ROOT is a git repository and the hosted
      // per-user home lives inside it. The workspace lists a PLAIN folder, so
      // `rev-parse --show-toplevel` answers with the ancestor repository.
      const ancestor = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-ancestor-')));
      try {
        git(ancestor, ['init', '-q', '-b', 'main']);
        git(ancestor, ['config', 'commit.gpgsign', 'false']);
        git(ancestor, ['commit', '-q', '--allow-empty', '-m', 'the shared data tree']);

        const nestedHome = path.join(ancestor, 'home');
        const plain = path.join(nestedHome, 'plain');
        fs.mkdirSync(plain, { recursive: true });
        const file = path.join(nestedHome, 'reactory.code-workspace');
        fs.writeFileSync(file, JSON.stringify({ folders: [{ name: 'Plain', path: './plain' }] }), 'utf8');

        process.env.REACTOR_HOME_PATH = nestedHome;
        workspaceGit.clear();

        // The writer is a spy here: the refusal has to happen before the
        // service asks for a single write.
        const writerSpy = {
          pull: jest.fn(),
          push: jest.fn(),
          createBranch: jest.fn(),
          checkout: jest.fn(),
          deleteBranch: jest.fn(),
        };
        const guarded = new ReactoryWorkspaceService(
          {} as any,
          context,
          undefined,
          writerSpy as any,
          new GitMutationLimiter({ max: 100, windowMs: 60_000 }),
        );

        const before = git(ancestor, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
        const code = await rejection(() => guarded.gitCreateBranch(file, 'Plain', { name: 'quinn-probe' }));

        expect(code).toBe('NOT_A_GIT_REPO');
        expect(writerSpy.createBranch).not.toHaveBeenCalled();
        expect(writerSpy.checkout).not.toHaveBeenCalled();
        // Nothing was created in the ancestor repository.
        expect(git(ancestor, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).toBe(before);
        // And the refusal is on the record, with its code.
        const last = audit.logAuditEvent.mock.calls[audit.logAuditEvent.mock.calls.length - 1][0];
        expect(last.metadata).toMatchObject({ outcome: 'refused', code: 'NOT_A_GIT_REPO' });
      } finally {
        process.env.REACTOR_HOME_PATH = home;
        removeTree(ancestor);
      }
    });

    it('lets a mutation through when the repository root is the listed folder, or a subdirectory of it', async () => {
      // The listed folder IS the repository root.
      const atRoot = await service.gitCreateBranch(workspaceFile, 'App', { name: 'feature/confined-root' });
      expect(atRoot.ok).toBe(true);
      expect(atRoot.git?.repositoryRoot).toBe(app);

      // A subdirectory of a listed repository: git reports the LISTED folder as
      // the root, which is inside the workspace, so this is allowed.
      const sub = path.join(app, 'src');
      fs.mkdirSync(sub, { recursive: true });
      const inSub = await service.gitCreateBranch(workspaceFile, sub, { name: 'feature/confined-sub' });

      expect(inSub.ok).toBe(true);
      expect(git(app, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toEqual(
        expect.arrayContaining(['feature/confined-root', 'feature/confined-sub']),
      );
    });

    it('requires a signed-in user', async () => {
      const anonymous = { ...context, user: null };
      const anonymousService = new ReactoryWorkspaceService({} as any, anonymous);

      expect(await rejection(() => anonymousService.gitPush(workspaceFile, 'App'))).toBe('INVALID_PATH');
      expect(audit.logAuditEvent).not.toHaveBeenCalled();
    });
  });

  /* -------------------------------------------------------------------- */

  describe('rate limiting (§6.10)', () => {
    it('refuses a user who asks for too many mutations, and audits the refusal', async () => {
      const limited = new ReactoryWorkspaceService(
        {} as any,
        context,
        undefined,
        undefined,
        new GitMutationLimiter({ max: 2, windowMs: 60_000 }),
      );

      const first = await limited.gitCreateBranch(workspaceFile, 'App', { name: 'feature/rate-1' });
      const second = await limited.gitCreateBranch(workspaceFile, 'App', { name: 'feature/rate-2' });
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);

      expect(await rejection(() => limited.gitCreateBranch(workspaceFile, 'App', { name: 'feature/rate-3' }))).toBe(
        'RATE_LIMITED',
      );

      // The branch was never created, and the refusal is on the record.
      expect(git(app, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
        'feature/rate-3',
      );
      const last = audit.logAuditEvent.mock.calls[audit.logAuditEvent.mock.calls.length - 1][0];
      expect(last.metadata).toMatchObject({ outcome: 'refused', code: 'RATE_LIMITED' });
    });

    it('counts per user: another user has their own window', async () => {
      const limiter = new GitMutationLimiter({ max: 1, windowMs: 60_000 });
      const first = new ReactoryWorkspaceService({} as any, context, undefined, undefined, limiter);

      await first.gitCreateBranch(workspaceFile, 'App', { name: 'feature/one-allowed' });

      const otherUser = new ObjectId().toString();
      const otherContext = { ...context, user: { _id: otherUser } };
      const second = new ReactoryWorkspaceService({} as any, otherContext, undefined, undefined, limiter);

      const view = await second.gitCreateBranch(workspaceFile, 'App', { name: 'feature/other-user' });
      expect(view.ok).toBe(true);
    });
  });
});
