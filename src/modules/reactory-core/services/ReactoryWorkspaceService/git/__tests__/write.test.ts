import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../../workspaceFile';
import { GIT_TOKEN_ENV } from '../credentials';
import { GitCommandError, runGitWrite, type GitWriteRunner } from '../runner';
import {
  IDENTITY_MISSING_MESSAGE,
  UNCLASSIFIED_FAILURE_MESSAGE,
  WorkspaceGitWriter,
} from '../write';

jest.setTimeout(60_000);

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
    else if (entry.isSymbolicLink()) fs.unlinkSync(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

/** Every file under `directory`, as text, for the "nothing was left behind" checks. */
const allTextUnder = (directory: string): string => {
  let collected = '';
  const walk = (current: string): void => {
    fs.readdirSync(current, { withFileTypes: true }).forEach((entry) => {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(entryPath);
      else if (entry.isFile()) collected += fs.readFileSync(entryPath, 'utf8');
    });
  };
  walk(directory);
  return collected;
};

const rejection = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return error instanceof WorkspaceError ? error.code : `unexpected:${String(error)}`;
  }
  return 'no-error';
};

interface IPair {
  root: string;
  /** A bare repository standing in for a remote — no network, no auth. */
  remote: string;
  /** The working clone the writer is pointed at. */
  work: string;
  /** A second clone, to make commits on the remote's behalf. */
  other: string;
}

describe('WorkspaceGitWriter — git mutations (WP-07)', () => {
  let tmp: string;
  let writer: WorkspaceGitWriter;
  let counter = 0;
  /** Every test server this file opened, so none is left listening. */
  const openServers: http.Server[] = [];

  /**
   * A repository, a bare remote and a second clone of it. Fresh per test: git
   * state is exactly what the test left, not what the last test did.
   */
  const makePair = (label: string): IPair => {
    counter += 1;
    const root = path.join(tmp, `${counter}-${label}`);
    const remote = path.join(root, 'remote.git');
    const work = path.join(root, 'work');
    const other = path.join(root, 'other');
    fs.mkdirSync(root, { recursive: true });

    git(root, ['init', '-q', '--bare', remote]);
    // The bare remote starts on `main`, so a clone checks out the branch the
    // commit below creates.
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    fs.mkdirSync(work, { recursive: true });
    git(work, ['init', '-q', '-b', 'main']);
    git(work, ['config', 'commit.gpgsign', 'false']);
    // A repository-local identity, as a developer's checkout has: the git child
    // our runner starts runs with GIT_CONFIG_GLOBAL=/dev/null, so it takes no
    // identity from the host, and a `pull --rebase` that has to replay a commit
    // needs one from the repository itself. (CI's git has an empty passwd name,
    // so without this the rebase fails there and only there.)
    git(work, ['config', 'user.name', 'Ann']);
    git(work, ['config', 'user.email', 'ann@example.com']);
    fs.writeFileSync(path.join(work, 'file.txt'), 'one\n', 'utf8');
    git(work, ['add', 'file.txt']);
    git(work, ['commit', '-q', '-m', 'one']);
    git(work, ['remote', 'add', 'origin', remote]);
    git(work, ['push', '-q', '--no-verify', '-u', 'origin', 'main']);

    git(root, ['clone', '-q', remote, other]);
    git(other, ['config', 'commit.gpgsign', 'false']);
    git(other, ['config', 'user.name', 'Bob']);
    git(other, ['config', 'user.email', 'bob@example.com']);

    return { root, remote, work, other };
  };

  /** A commit made through the second clone and pushed to the bare remote. */
  const commitFromElsewhere = (pair: IPair, file: string, text: string): string => {
    fs.writeFileSync(path.join(pair.other, file), text, 'utf8');
    git(pair.other, ['add', file]);
    git(pair.other, ['commit', '-q', '-m', `remote change to ${file}`]);
    git(pair.other, ['push', '-q', '--no-verify', 'origin', 'main']);
    return git(pair.other, ['rev-parse', 'HEAD']);
  };

  /** A server that answers every git request with 401 — a remote that wants auth. */
  const startAuthServer = async (): Promise<number> => {
    const server = http.createServer((_request, response) => {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="reactory-test"' });
      response.end('authentication required');
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    return typeof address === 'object' && address ? address.port : 0;
  };

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-git-write-')));
    writer = new WorkspaceGitWriter();
  });

  afterAll(() => {
    openServers.forEach((server) => server.close());
    removeTree(tmp);
  });

  /* ------------------------------------------- acceptance criterion 1 */

  describe('push, pull and branches against a bare local remote', () => {
    it('pushes a local commit to the remote', async () => {
      const pair = makePair('push');
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'local work']);

      const result = await writer.push(pair.work, { remote: 'origin', branch: 'main' });

      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/Pushed/);
      expect(result.repositoryRoot).toBe(pair.work);
      expect(result.branch).toBe('main');
      // The remote's ref is the commit the local branch points at.
      expect(git(pair.remote, ['rev-parse', 'refs/heads/main'])).toBe(git(pair.work, ['rev-parse', 'HEAD']));
    });

    it('fast-forwards a pull and reports the branch it is on', async () => {
      const pair = makePair('pull');
      const remoteHead = commitFromElsewhere(pair, 'file.txt', 'two\n');

      const result = await writer.pull(pair.work, {});

      expect(result.ok).toBe(true);
      expect(result.branch).toBe('main');
      expect(git(pair.work, ['rev-parse', 'HEAD'])).toBe(remoteHead);
      expect(fs.readFileSync(path.join(pair.work, 'file.txt'), 'utf8')).toBe('two\n');
    });

    it('creates a branch without switching to it, and leaves HEAD where it was', async () => {
      const pair = makePair('create-branch');
      const head = git(pair.work, ['rev-parse', 'HEAD']);

      const result = await writer.createBranch(pair.work, { name: 'feature/login', checkout: false });

      expect(result.ok).toBe(true);
      expect(result.branch).toBe('main');
      expect(git(pair.work, ['rev-parse', 'refs/heads/feature/login'])).toBe(head);
      expect(git(pair.work, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    });

    it('creates a branch and checks it out when asked, from a start point', async () => {
      const pair = makePair('create-branch-checkout');
      const startPoint = commitFromElsewhere(pair, 'file.txt', 'two\n');
      await writer.pull(pair.work, {});

      const result = await writer.createBranch(pair.work, {
        name: 'feature/from-head',
        checkout: true,
        startPoint: 'main',
      });

      expect(result.ok).toBe(true);
      expect(result.branch).toBe('feature/from-head');
      expect(git(pair.work, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature/from-head');
      expect(git(pair.work, ['rev-parse', 'HEAD'])).toBe(startPoint);
    });

    it('checks out an existing branch', async () => {
      const pair = makePair('checkout');
      await writer.createBranch(pair.work, { name: 'feature/one' });

      const result = await writer.checkout(pair.work, 'feature/one');

      expect(result.ok).toBe(true);
      expect(result.branch).toBe('feature/one');
      expect(git(pair.work, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature/one');
    });

    it('deletes a local branch and leaves the remote alone', async () => {
      const pair = makePair('delete-local');
      await writer.createBranch(pair.work, { name: 'feature/gone' });

      const result = await writer.deleteBranch(pair.work, { name: 'feature/gone' });

      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/Deleted the branch/);
      const branches = git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
      expect(branches.split('\n')).not.toContain('feature/gone');
      // Nothing was asked of the remote, and nothing happened on it.
      expect(git(pair.remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toEqual([
        'main',
      ]);
    });

    it('deletes a branch locally and on the remote', async () => {
      const pair = makePair('delete-remote');
      await writer.createBranch(pair.work, { name: 'feature/both' });
      await writer.push(pair.work, { remote: 'origin', branch: 'feature/both' });
      expect(git(pair.remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toContain(
        'feature/both',
      );

      await writer.checkout(pair.work, 'main');
      const result = await writer.deleteBranch(pair.work, {
        name: 'feature/both',
        remote: 'origin',
        deleteRemote: true,
      });

      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/locally and on origin/);
      expect(git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
        'feature/both',
      );
      expect(git(pair.remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
        'feature/both',
      );
    });

    it('pushes a new branch with -u so it tracks the remote', async () => {
      const pair = makePair('set-upstream');
      await writer.createBranch(pair.work, { name: 'feature/tracked', checkout: true });

      const result = await writer.push(pair.work, { remote: 'origin', setUpstream: true });

      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/upstream/);
      expect(git(pair.work, ['rev-parse', '--abbrev-ref', 'feature/tracked@{upstream}'])).toBe('origin/feature/tracked');
    });
  });

  /* ------------------------------------------- acceptance criterion 2 */

  describe('a remote that needs a credential', () => {
    it('fails with AUTH_FAILED and no credential — quickly, not as a hang', async () => {
      const pair = makePair('auth');
      const port = await startAuthServer();
      git(pair.work, ['remote', 'set-url', 'origin', `http://127.0.0.1:${port}/private.git`]);
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'local work']);

      const started = Date.now();
      const code = await rejection(() => writer.push(pair.work, { remote: 'origin', branch: 'main' }));

      expect(code).toBe('AUTH_FAILED');
      // GIT_TERMINAL_PROMPT=0 and an empty askpass mean git gives up at once.
      expect(Date.now() - started).toBeLessThan(20_000);
    });

    it('fails a pull the same way', async () => {
      const pair = makePair('auth-pull');
      const port = await startAuthServer();
      git(pair.work, ['remote', 'set-url', 'origin', `http://127.0.0.1:${port}/private.git`]);

      expect(await rejection(() => writer.pull(pair.work, {}))).toBe('AUTH_FAILED');
    });

    it('offers the shim token when one is given, and still reports the refusal', async () => {
      // The test server refuses every credential, so the request is answered
      // twice: once without, then with the token the shim handed git.
      const pair = makePair('auth-token');
      const authorizations: string[] = [];
      const server = http.createServer((request, response) => {
        if (request.headers.authorization) authorizations.push(request.headers.authorization);
        response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="reactory-test"' });
        response.end('no');
      });
      openServers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      git(pair.work, ['remote', 'set-url', 'origin', `http://127.0.0.1:${port}/private.git`]);
      const token = 'ghp_shimtokenforaskpass';

      const code = await rejection(() => writer.push(pair.work, { remote: 'origin', branch: 'main', token }));

      expect(code).toBe('AUTH_FAILED');
      // The shim answered git's prompt: the token went out in the Basic header.
      const expected = `Basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`;
      expect(authorizations).toContain(expected);
      server.close();
    });
  });

  /* ------------------------------------------- acceptance criterion 3 */

  describe('refusals git makes', () => {
    it('reports a non-fast-forward push as NON_FAST_FORWARD and changes nothing', async () => {
      const pair = makePair('non-ff');
      commitFromElsewhere(pair, 'file.txt', 'two\n');
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'a commit the remote does not have']);
      const localHead = git(pair.work, ['rev-parse', 'HEAD']);
      const remoteHead = git(pair.remote, ['rev-parse', 'refs/heads/main']);

      const code = await rejection(() => writer.push(pair.work, { remote: 'origin', branch: 'main' }));

      expect(code).toBe('NON_FAST_FORWARD');
      expect(git(pair.remote, ['rev-parse', 'refs/heads/main'])).toBe(remoteHead);
      expect(git(pair.work, ['rev-parse', 'HEAD'])).toBe(localHead);
    });

    it('reports a pull git will not do over local changes as DIRTY_WORKING_TREE', async () => {
      const pair = makePair('dirty');
      commitFromElsewhere(pair, 'file.txt', 'two\n');
      fs.writeFileSync(path.join(pair.work, 'file.txt'), 'local edits not committed\n', 'utf8');

      const code = await rejection(() => writer.pull(pair.work, {}));

      expect(code).toBe('DIRTY_WORKING_TREE');
      // Git refused, so the local edit is still there and untouched.
      expect(fs.readFileSync(path.join(pair.work, 'file.txt'), 'utf8')).toBe('local edits not committed\n');
    });

    it('reports a branch that is already there as BRANCH_EXISTS', async () => {
      const pair = makePair('exists');
      await writer.createBranch(pair.work, { name: 'feature/dup' });

      expect(await rejection(() => writer.createBranch(pair.work, { name: 'feature/dup' }))).toBe('BRANCH_EXISTS');
    });

    it('reports a checkout of a branch that does not exist as BRANCH_NOT_FOUND', async () => {
      const pair = makePair('missing');

      expect(await rejection(() => writer.checkout(pair.work, 'feature/nope'))).toBe('BRANCH_NOT_FOUND');
      expect(git(pair.work, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    });

    it('refuses to delete a branch whose commits are not merged unless forced', async () => {
      const pair = makePair('unmerged');
      await writer.createBranch(pair.work, { name: 'feature/unmerged', checkout: true });
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'work only on this branch']);
      await writer.checkout(pair.work, 'main');

      expect(await rejection(() => writer.deleteBranch(pair.work, { name: 'feature/unmerged' }))).toBe(
        'BRANCH_NOT_MERGED',
      );

      const forced = await writer.deleteBranch(pair.work, { name: 'feature/unmerged', force: true });
      expect(forced.ok).toBe(true);
      expect(git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
        'feature/unmerged',
      );
    });

    it('refuses to delete the branch that is checked out, and says so before running git', async () => {
      const pair = makePair('current');
      const runWrite: GitWriteRunner = jest.fn(async () => '');
      const watchful = new WorkspaceGitWriter({ runWrite });

      expect(await rejection(() => watchful.deleteBranch(pair.work, { name: 'main' }))).toBe('BRANCH_CHECKED_OUT');
      // Nothing was spawned for a delete that was never going to happen.
      expect(runWrite).not.toHaveBeenCalled();
    });

    it('reports a branch with no upstream as NO_UPSTREAM, and publishes it with setUpstream', async () => {
      const pair = makePair('no-upstream');
      await writer.createBranch(pair.work, { name: 'feature/fresh', checkout: true });

      expect(await rejection(() => writer.push(pair.work, { remote: 'origin' }))).toBe('NO_UPSTREAM');

      const published = await writer.push(pair.work, { remote: 'origin', setUpstream: true });

      expect(published.ok).toBe(true);
      expect(published.message).toMatch(/upstream/);
      expect(git(pair.work, ['rev-parse', '--abbrev-ref', 'feature/fresh@{upstream}'])).toBe('origin/feature/fresh');
    });

    it('reports a repository that is not one as NOT_A_GIT_REPO', async () => {
      const plain = path.join(tmp, 'plain-dir');
      fs.mkdirSync(plain, { recursive: true });

      expect(await rejection(() => writer.push(plain, {}))).toBe('NOT_A_GIT_REPO');
    });
  });

  /* ------------------------------------------- acceptance criterion 4 */

  describe('concurrency and the repository guards', () => {
    it('refuses a second mutation on the same repository while the first is running', async () => {
      const pair = makePair('mutex');
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'to push']);

      // Both calls start in the same tick: the first takes the lock before it
      // awaits anything, so the second is told the repository is busy.
      const [first, second] = await Promise.allSettled([
        writer.push(pair.work, { remote: 'origin', branch: 'main' }),
        writer.push(pair.work, { remote: 'origin', branch: 'main' }),
      ]);

      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual(['fulfilled', 'rejected']);
      const refused = (first.status === 'rejected' ? first : second) as PromiseRejectedResult;
      expect(refused.reason).toBeInstanceOf(WorkspaceError);
      expect((refused.reason as WorkspaceError).code).toBe('OPERATION_IN_PROGRESS');

      // The repository is free again once the operations finish.
      expect(writer.isBusy(pair.work)).toBe(false);
    });

    it('refuses a repository that is locked by another git process (index.lock)', async () => {
      const pair = makePair('index-lock');
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'to push']);
      fs.writeFileSync(path.join(pair.work, '.git', 'index.lock'), '', 'utf8');

      const code = await rejection(() => writer.push(pair.work, { remote: 'origin', branch: 'main' }));

      expect(code).toBe('OPERATION_IN_PROGRESS');
      // git was left alone: the lock is still there, and the remote did not move.
      expect(fs.existsSync(path.join(pair.work, '.git', 'index.lock'))).toBe(true);
      fs.unlinkSync(path.join(pair.work, '.git', 'index.lock'));
      expect(git(pair.remote, ['rev-parse', 'refs/heads/main'])).not.toBe(git(pair.work, ['rev-parse', 'HEAD']));

      // With the lock gone the same call succeeds.
      const ok = await writer.push(pair.work, { remote: 'origin', branch: 'main' });
      expect(ok.ok).toBe(true);
    });

    it('reports a merge in progress as CONFLICT and a rebase as OPERATION_IN_PROGRESS', async () => {
      const pair = makePair('markers');
      fs.writeFileSync(path.join(pair.work, '.git', 'MERGE_HEAD'), `${git(pair.work, ['rev-parse', 'HEAD'])}\n`);
      expect(await rejection(() => writer.createBranch(pair.work, { name: 'feature/x' }))).toBe('CONFLICT');
      fs.unlinkSync(path.join(pair.work, '.git', 'MERGE_HEAD'));

      fs.mkdirSync(path.join(pair.work, '.git', 'rebase-merge'), { recursive: true });
      expect(await rejection(() => writer.createBranch(pair.work, { name: 'feature/x' }))).toBe(
        'OPERATION_IN_PROGRESS',
      );
      fs.rmdirSync(path.join(pair.work, '.git', 'rebase-merge'));
    });

    it('locks the repository root, so a mutation through a subfolder cannot race one at the root', async () => {
      const pair = makePair('mutex-subdir');
      const subfolder = path.join(pair.work, 'src');
      fs.mkdirSync(subfolder, { recursive: true });
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'to push']);

      // The push is slowed down, so the call through the subfolder is certain
      // to arrive while the repository root is still locked.
      const slow: GitWriteRunner = async (repoPath, args, options) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return runGitWrite(repoPath, args, options);
      };
      const watchful = new WorkspaceGitWriter({ runWrite: slow });

      const [pushed, branched] = await Promise.allSettled([
        watchful.push(pair.work, { remote: 'origin', branch: 'main' }),
        watchful.createBranch(subfolder, { name: 'feature/sub' }),
      ]);

      expect(pushed.status).toBe('fulfilled');
      expect(branched.status).toBe('rejected');
      const refusal = (branched as PromiseRejectedResult).reason as WorkspaceError;
      expect(refusal).toBeInstanceOf(WorkspaceError);
      expect(refusal.code).toBe('OPERATION_IN_PROGRESS');
    });
  });

  /* ------------------------------------------- acceptance criterion 5 */

  describe('names are refused before any process is spawned', () => {
    const BAD_NAMES = ['-x', '--force', 'a..b', 'a@{b', 'a:(b', 'a b', 'a\\b', '/abs', '.hidden', ''];

    it('refuses a branch name that is not a name, without running git at all', async () => {
      const run: jest.Mock = jest.fn(async () => '');
      const runWrite: jest.Mock = jest.fn(async () => '');
      const watchful = new WorkspaceGitWriter({
        run: run as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: runWrite as unknown as GitWriteRunner,
      });

      for (const name of BAD_NAMES) {
        expect(await rejection(() => watchful.createBranch('/repo', { name }))).toBe('INVALID_BRANCH_NAME');
        expect(await rejection(() => watchful.checkout('/repo', name))).toBe('INVALID_BRANCH_NAME');
        expect(await rejection(() => watchful.deleteBranch('/repo', { name }))).toBe('INVALID_BRANCH_NAME');
      }

      expect(run).not.toHaveBeenCalled();
      expect(runWrite).not.toHaveBeenCalled();
    });

    it('refuses a remote or start-point name that is not a name, without running git at all', async () => {
      const run: jest.Mock = jest.fn(async () => '');
      const runWrite: jest.Mock = jest.fn(async () => '');
      const watchful = new WorkspaceGitWriter({
        run: run as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: runWrite as unknown as GitWriteRunner,
      });

      // An optional argument that is empty means "not given", so only the names
      // with something in them are refused here.
      const optionalBadNames = BAD_NAMES.filter((name) => name.length > 0);
      for (const name of optionalBadNames) {
        expect(await rejection(() => watchful.push('/repo', { remote: name, branch: 'main' }))).toBe(
          'INVALID_BRANCH_NAME',
        );
        expect(await rejection(() => watchful.pull('/repo', { remote: 'origin', branch: name }))).toBe(
          'INVALID_BRANCH_NAME',
        );
        expect(await rejection(() => watchful.createBranch('/repo', { name: 'ok', startPoint: name }))).toBe(
          'INVALID_BRANCH_NAME',
        );
        expect(await rejection(() => watchful.deleteBranch('/repo', { name: 'ok', deleteRemote: true, remote: name }))).toBe(
          'INVALID_BRANCH_NAME',
        );
      }

      expect(run).not.toHaveBeenCalled();
      expect(runWrite).not.toHaveBeenCalled();
    });

    it('refuses a command line the runner was never going to run, without spawning', async () => {
      // The writer builds its argv from names that already passed, so the runner
      // refusing one is a bug — it stays a `GitArgumentError`, not a client code.
      const pair = makePair('argv');
      const spy = jest.spyOn(require('child_process'), 'execFile');
      try {
        const code = await rejection(() => writer.push(pair.work, { remote: 'origin;rm -rf /', branch: 'main' }));
        expect(code).toBe('INVALID_BRANCH_NAME');
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  /* ------------------------------------------- acceptance criterion 6 */

  describe('the token goes only where it may', () => {
    it('is never in argv, never on disk, and its shim is gone when the call returns', async () => {
      const pair = makePair('token-hygiene');
      const token = 'ghp_neverletthisout0123456789';
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'to push']);

      const calls: Array<{ args: string[]; env: Record<string, string>; shimPresent: boolean }> = [];
      const spy: GitWriteRunner = (repoPath, args, options) => {
        const shim = options?.env?.GIT_ASKPASS ?? '';
        calls.push({
          args: [...args],
          env: { ...(options?.env ?? {}) },
          // The shim has to be there while the child is running.
          shimPresent: shim.length > 0 && fs.existsSync(shim),
        });
        return runGitWrite(repoPath, args, options);
      };
      const watchful = new WorkspaceGitWriter({ runWrite: spy });

      const result = await watchful.push(pair.work, { remote: 'origin', branch: 'main', token });

      expect(result.ok).toBe(true);
      expect(calls.length).toBeGreaterThan(0);

      let shimPath = '';
      calls.forEach((call) => {
        // No argument carries the token.
        call.args.forEach((arg) => expect(arg).not.toContain(token));
        // The environment carries it — and only the environment: the shim's path
        // is what git is pointed at.
        expect(call.env[GIT_TOKEN_ENV]).toBe(token);
        shimPath = call.env.GIT_ASKPASS;
        expect(call.shimPresent).toBe(true); // it was there while git ran
      });

      // After the call: the shim and its folder are gone.
      expect(shimPath).not.toBe('');
      expect(fs.existsSync(shimPath)).toBe(false);
      expect(fs.existsSync(path.dirname(shimPath))).toBe(false);

      // Nothing in the workspace, the remote or a leftover file holds the token.
      expect(allTextUnder(pair.root)).not.toContain(token);
      // The token is not in the repository's config either — no credential was
      // written into .git/config.
      expect(fs.readFileSync(path.join(pair.work, '.git', 'config'), 'utf8')).not.toContain(token);
    });

    it('keeps the token out of an error message when git echoes the remote back', async () => {
      const pair = makePair('token-error');
      const token = 'ghp_echoedback0123456789';
      const port = await startAuthServer();
      // A remote URL that carries the credential itself: git echoes this address
      // in its failure message, and the message must come back scrubbed.
      git(pair.work, ['remote', 'set-url', 'origin', `http://x-access-token:${token}@127.0.0.1:${port}/r.git`]);

      const error = await writer.push(pair.work, { remote: 'origin', branch: 'main', token }).catch((err) => err);

      expect(error).toBeInstanceOf(WorkspaceError);
      expect((error as WorkspaceError).code).toBe('AUTH_FAILED');
      expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(token);
    });
  });

  /* ------------------------------------------- acceptance criterion 7 */

  describe('deleting a branch a remote does not have', () => {
    it('refuses cleanly with BRANCH_NOT_FOUND and leaves the remote exactly as it was', async () => {
      const pair = makePair('delete-missing-remote');
      await writer.createBranch(pair.work, { name: 'feature/only-local' });
      const remoteBefore = git(pair.remote, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']);

      const code = await rejection(() =>
        writer.deleteBranch(pair.work, { name: 'feature/only-local', deleteRemote: true, remote: 'origin' }),
      );

      expect(code).toBe('BRANCH_NOT_FOUND');
      expect(git(pair.remote, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])).toBe(remoteBefore);
      // The remote delete failed first, so the local branch is still there too.
      expect(git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toContain(
        'feature/only-local',
      );
    });
  });

  /* --------------------------------- the repository root is confined (F1) */

  describe('the repository a mutation acts on is confined', () => {
    it('refuses a root outside the folders it was given, and spawns no write', async () => {
      const pair = makePair('confine-root');
      const elsewhere = path.join(pair.root, 'not-this-one');
      fs.mkdirSync(elsewhere, { recursive: true });
      const before = git(pair.work, ['for-each-ref', '--format=%(refname)', 'refs/heads']);

      const runWrite: jest.Mock = jest.fn(async () => '');
      const watchful = new WorkspaceGitWriter({ runWrite: runWrite as unknown as GitWriteRunner });

      // `pair.work` is a repository root; the caller was only given `elsewhere`.
      const code = await rejection(() =>
        watchful.createBranch(pair.work, { name: 'feature/must-not-exist', within: [elsewhere] }),
      );

      expect(code).toBe('NOT_A_GIT_REPO');
      expect(runWrite).not.toHaveBeenCalled();
      expect(git(pair.work, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).toBe(before);
    });

    it('refuses through a subdirectory too — the root is still the ancestor', async () => {
      const pair = makePair('confine-root-sub');
      const sub = path.join(pair.work, 'src');
      fs.mkdirSync(sub, { recursive: true });

      const code = await rejection(() =>
        writer.createBranch(sub, { name: 'feature/nope', within: [path.join(pair.root, 'elsewhere')] }),
      );

      expect(code).toBe('NOT_A_GIT_REPO');
      expect(git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).not.toContain(
        'feature/nope',
      );
    });

    it('allows a root that is the folder it was given, and allows a subdirectory of it', async () => {
      const pair = makePair('confine-root-ok');
      const sub = path.join(pair.work, 'src');
      fs.mkdirSync(sub, { recursive: true });

      const atRoot = await writer.createBranch(pair.work, { name: 'feature/inside', within: [pair.work] });
      const inSub = await writer.createBranch(sub, { name: 'feature/inside-sub', within: [pair.work] });

      expect(atRoot.ok).toBe(true);
      expect(inSub.ok).toBe(true);
      expect(git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toEqual(
        expect.arrayContaining(['feature/inside', 'feature/inside-sub']),
      );
    });

    it('takes the root as it is when no folders are named (a direct writer call)', async () => {
      const pair = makePair('confine-root-none');
      const result = await writer.createBranch(pair.work, { name: 'feature/no-list' });
      expect(result.ok).toBe(true);
    });
  });

  /* --------------------------------- the rest of the options the API offers */

  describe('the options pull, push and createBranch accept', () => {
    it('pulls with --rebase when asked, and fast-forwards by default', async () => {
      const pair = makePair('pull-rebase');
      // A local commit and a remote commit: --ff-only refuses, --rebase replays.
      fs.writeFileSync(path.join(pair.work, 'local.txt'), 'local\n', 'utf8');
      git(pair.work, ['add', 'local.txt']);
      git(pair.work, ['commit', '-q', '-m', 'local work']);
      commitFromElsewhere(pair, 'other.txt', 'remote work\n');

      expect(await rejection(() => writer.pull(pair.work, {}))).toBe('NON_FAST_FORWARD');

      const result = await writer.pull(pair.work, { rebase: true });

      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/Rebased/);
      expect(fs.readFileSync(path.join(pair.work, 'local.txt'), 'utf8')).toBe('local\n');
      expect(fs.readFileSync(path.join(pair.work, 'other.txt'), 'utf8')).toBe('remote work\n');
    });

    it('pushes with no options at all when the branch already tracks its upstream', async () => {
      const pair = makePair('push-defaults');
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'to push']);

      const result = await writer.push(pair.work);

      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/Pushed/);
      expect(git(pair.remote, ['rev-parse', 'refs/heads/main'])).toBe(git(pair.work, ['rev-parse', 'HEAD']));
    });

    it('creates a branch from a start point without checking it out', async () => {
      const pair = makePair('branch-start-point');
      git(pair.work, ['commit', '-q', '--allow-empty', '-m', 'second']);
      // A start point has to be a name this service will put on the command
      // line, so it is a branch (`main~1` — a rev expression — is refused).
      const older = git(pair.work, ['rev-parse', 'HEAD~1']);
      git(pair.work, ['branch', 'base', 'HEAD~1']);

      const result = await writer.createBranch(pair.work, { name: 'feature/from-start', startPoint: 'base' });

      expect(result.ok).toBe(true);
      expect(git(pair.work, ['rev-parse', 'refs/heads/feature/from-start'])).toBe(older);
      expect(git(pair.work, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    });
  });

  /* ------------------------------- the writer's own defensive paths (F2) */

  describe('how the writer reads the repository, when git answers strangely', () => {
    const writerWith = (run: jest.Mock, runWrite?: jest.Mock): WorkspaceGitWriter =>
      new WorkspaceGitWriter({
        run: run as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: (runWrite ?? jest.fn(async () => '')) as unknown as GitWriteRunner,
      });

    it('treats an empty rev-parse answer as not a repository, and writes nothing', async () => {
      const runWrite: jest.Mock = jest.fn(async () => '');
      const watchful = writerWith(jest.fn(async () => '\n'), runWrite);

      expect(await rejection(() => watchful.createBranch('/repo', { name: 'feature/x' }))).toBe('NOT_A_GIT_REPO');
      expect(runWrite).not.toHaveBeenCalled();
    });

    it('maps an unreadable repository to GIT_UNAVAILABLE and an unknown failure is rethrown as it is', async () => {
      const unreadable = jest.fn(async () => {
        throw new GitCommandError('rev-parse --show-toplevel', 128, 'fatal: detected dubious ownership in repository');
      });
      expect(await rejection(() => writerWith(unreadable).push('/repo', {}))).toBe('GIT_UNAVAILABLE');

      const broken = jest.fn(async () => {
        throw new TypeError('a bug in the caller');
      });
      await expect(writerWith(broken).push('/repo', {})).rejects.toThrow(TypeError);
    });

    it('refuses a blank path before anything else', async () => {
      expect(await rejection(() => writer.createBranch('   ', { name: 'feature/x' }))).toBe('NOT_A_GIT_REPO');
    });

    it('refuses a directory that does not exist (the realpath fallback), with no write', async () => {
      const runWrite: jest.Mock = jest.fn(async () => '');
      const watchful = new WorkspaceGitWriter({ runWrite: runWrite as unknown as GitWriteRunner });

      const code = await rejection(() =>
        watchful.createBranch(path.join(tmp, 'no-such-directory'), { name: 'feature/x' }),
      );

      // git cannot change into the directory: an unreadable repository, not a
      // repository that is there — and no write is attempted either way.
      expect(code).toBe('GIT_UNAVAILABLE');
      expect(runWrite).not.toHaveBeenCalled();
    });

    it('reports a detached HEAD as no branch rather than failing the operation', async () => {
      const pair = makePair('detached');
      await writer.createBranch(pair.work, { name: 'feature/to-delete' });
      git(pair.work, ['checkout', '-q', '--detach', 'HEAD']);
      expect(git(pair.work, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');

      const result = await writer.deleteBranch(pair.work, { name: 'feature/to-delete' });

      expect(result.ok).toBe(true);
      expect(result.branch).toBeNull();
    });

    it('echoes a long name back truncated, and never echoes a value that is not a string', async () => {
      const longName = `${'a'.repeat(100)}-bad name`;
      const longError = await writer.createBranch('/repo', { name: longName }).catch((err) => err);
      expect((longError as WorkspaceError).code).toBe('INVALID_BRANCH_NAME');
      expect((longError as WorkspaceError).message).toContain('…');
      expect((longError as WorkspaceError).message).not.toContain(longName);

      // A number where a name belongs is refused like any other bad name.
      const odd = await writer.createBranch('/repo', { name: 42 as unknown as string }).catch((err) => err);
      expect((odd as WorkspaceError).code).toBe('INVALID_BRANCH_NAME');
    });

    it('passes a WorkspaceError from the runner through, and rethrows anything else', async () => {
      const unavailable = jest.fn(async () => {
        throw new WorkspaceError('GIT_UNAVAILABLE', 'git is not installed on this host');
      });
      const error = await writerWith(jest.fn(async () => '/repo'), unavailable)
        .createBranch('/repo', { name: 'feature/x' })
        .catch((err) => err);
      expect((error as WorkspaceError).code).toBe('GIT_UNAVAILABLE');
      expect((error as WorkspaceError).message).toBe('git is not installed on this host');

      const broken = jest.fn(async () => {
        throw new TypeError('a bug');
      });
      await expect(writerWith(jest.fn(async () => '/repo'), broken).createBranch('/repo', { name: 'feature/x' }))
        .rejects.toThrow(TypeError);
    });

    it('skips the lock guard when it cannot read .git, and refuses a .git it cannot follow', async () => {
      const plain = path.join(tmp, 'no-dot-git');
      fs.mkdirSync(plain, { recursive: true });
      const runWrite: jest.Mock = jest.fn(async () => '');
      const noGitDir = new WorkspaceGitWriter({
        run: jest.fn(async () => `${plain}\n`) as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: runWrite as unknown as GitWriteRunner,
      });

      // No .git at all: git already said this is the root, so the guard has
      // nothing to read and lets the write through.
      await expect(noGitDir.createBranch(plain, { name: 'feature/x' })).resolves.toMatchObject({ ok: true });
      expect(runWrite).toHaveBeenCalled();

      // A .git file that is not a gitdir pointer: the guard stands aside rather
      // than guessing at the repository's real directory.
      const odd = path.join(tmp, 'odd-dot-git');
      fs.mkdirSync(odd, { recursive: true });
      fs.writeFileSync(path.join(odd, '.git'), 'this is not a gitdir pointer\n', 'utf8');
      const oddWriter = new WorkspaceGitWriter({
        run: jest.fn(async () => `${odd}\n`) as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: jest.fn(async () => '') as unknown as GitWriteRunner,
      });
      await expect(oddWriter.createBranch(odd, { name: 'feature/x' })).resolves.toMatchObject({ ok: true });

      // A .git it cannot read and that is not a directory (mode 000): the read
      // fails, the stat succeeds, and the guard stands aside — it never opens
      // the path again after the check.
      const unreadable = path.join(tmp, 'unreadable-dot-git');
      fs.mkdirSync(unreadable, { recursive: true });
      const unreadableFile = path.join(unreadable, '.git');
      fs.writeFileSync(unreadableFile, 'gitdir: somewhere\n', 'utf8');
      fs.chmodSync(unreadableFile, 0o000);
      const unreadableWriter = new WorkspaceGitWriter({
        run: jest.fn(async () => `${unreadable}\n`) as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: jest.fn(async () => '') as unknown as GitWriteRunner,
      });
      await expect(unreadableWriter.createBranch(unreadable, { name: 'feature/x' })).resolves.toMatchObject({
        ok: true,
      });
      fs.chmodSync(unreadableFile, 0o644);

      // A gitdir that points at a directory that is not there: nothing to read
      // the markers from, so the guard stands aside rather than guessing.
      const dangling = path.join(tmp, 'dangling-dot-git');
      fs.mkdirSync(dangling, { recursive: true });
      fs.writeFileSync(path.join(dangling, '.git'), 'gitdir: /no/such/gitdir\n', 'utf8');
      const danglingWriter = new WorkspaceGitWriter({
        run: jest.fn(async () => `${dangling}\n`) as unknown as (repoPath: string, args: string[]) => Promise<string>,
        runWrite: jest.fn(async () => '') as unknown as GitWriteRunner,
      });
      await expect(danglingWriter.createBranch(dangling, { name: 'feature/x' })).resolves.toMatchObject({
        ok: true,
      });
    });

    it('works in a linked worktree, where .git is a file pointing at the shared repository', async () => {
      const pair = makePair('worktree');
      const worktree = path.join(pair.root, 'linked');
      git(pair.work, ['worktree', 'add', '-q', '-b', 'feature/linked', worktree]);
      expect(fs.statSync(path.join(worktree, '.git')).isFile()).toBe(true);

      const result = await writer.createBranch(worktree, { name: 'feature/from-worktree' });

      expect(result.ok).toBe(true);
      expect(result.branch).toBe('feature/linked');
      // The branch landed in the shared repository the worktree belongs to.
      expect(git(pair.work, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')).toContain(
        'feature/from-worktree',
      );
    });
  });

  /* ------------------------------- a repository with no identity (CI finding) */

  describe('a rebase that git cannot make because the repository has no identity', () => {
    it('says what to set, not "git refused the command"', async () => {
      const pair = makePair('identity');
      // A repository that has no identity of its own: exactly the shape the git
      // child sees, because GIT_CONFIG_GLOBAL is /dev/null for a write.
      git(pair.work, ['config', '--unset', 'user.name']);
      git(pair.work, ['config', '--unset', 'user.email']);
      const runWrite: GitWriteRunner = async () => {
        throw new GitCommandError(
          'pull --rebase origin main',
          128,
          'Committer identity unknown\n\n*** Please tell me who you are.\nfatal: empty ident name (for <runner@host>) not allowed\n',
        );
      };
      const watchful = new WorkspaceGitWriter({ runWrite });

      const error = await watchful.pull(pair.work, { rebase: true }).catch((err) => err);

      expect(error).toBeInstanceOf(WorkspaceError);
      const refusal = error as WorkspaceError;
      expect(refusal.code).toBe('GIT_UNAVAILABLE');
      expect(refusal.message).toBe(IDENTITY_MISSING_MESSAGE);
      expect(refusal.message).toContain('user.name');
      expect(refusal.message).not.toBe(UNCLASSIFIED_FAILURE_MESSAGE);
      expect(refusal.details).toContain('Committer identity unknown');
    });
  });

  /* ------------------------------------------- unclassified refusals (F3) */

  describe('a refusal git makes in a way this module does not recognise', () => {
    it('reports GIT_UNAVAILABLE but never says git is missing, and keeps the stderr in details', async () => {
      const pair = makePair('unclassified');
      const stderr = "fatal: something a future git version invented\nsecond line\n";
      const runWrite: GitWriteRunner = async () => {
        throw new GitCommandError('branch feature/x', 1, stderr);
      };
      const watchful = new WorkspaceGitWriter({ runWrite });

      const error = await watchful.createBranch(pair.work, { name: 'feature/x' }).catch((err) => err);

      expect(error).toBeInstanceOf(WorkspaceError);
      const refusal = error as WorkspaceError;
      expect(refusal.code).toBe('GIT_UNAVAILABLE');
      expect(refusal.message).toBe(UNCLASSIFIED_FAILURE_MESSAGE);
      expect(refusal.message).not.toMatch(/not available|not installed/i);
      expect(refusal.details).toContain('something a future git version invented');
    });
  });
});
