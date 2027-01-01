import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import { ReactoryWorkspaceService } from '../index';
import { WorkspaceError } from '../workspaceFile';
import {
  WORKSPACE_GIT_FLAG,
  WORKSPACE_GIT_FLAG_ID,
  assertWorkspaceGitEnabled,
  isWorkspaceGitEnabled,
} from '../featureFlag';
import { GitMutationLimiter } from '../git/rateLimit';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
}));

/**
 * WP-11 — the workspace-and-git feature is behind the `core.WorkspaceGit@1.0.0`
 * flag, and the server is the control: a tenant that has not turned it on must
 * not be able to reach the feature by calling a mutation directly.
 *
 * With the flag OFF nothing is touched at all — the refusals below are raised
 * before a path is resolved, before a git process is spawned and before a
 * single byte is written to disk. With it ON the same calls do the work; that
 * is what the other suites in this folder cover, and the last test here is the
 * bridge between the two.
 */

const ENV_KEYS = [
  'APP_DATA_ROOT',
  'IS_DESKTOP_INSTALL',
  'REACTOR_HOME_PATH',
  'REACTOR_DESKTOP_ROOT',
  'REACTOR_WORKSPACE_ROOT',
] as const;

const FLAG_ON = [{ feature: WORKSPACE_GIT_FLAG, enabled: true, value: true }];

const rejection = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return error instanceof WorkspaceError ? error.code : `unexpected:${String(error)}`;
  }
  return 'no-error';
};

const rejectionOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return error instanceof WorkspaceError ? error.code : `unexpected:${String(error)}`;
  }
  return 'no-error';
};

const removeTree = (directory: string): void => {
  if (!fs.existsSync(directory)) return;
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

describe('workspace feature flag — core.WorkspaceGit@1.0.0 (WP-11)', () => {
  /* ------------------------------------------------------- reading the flag */

  describe('isWorkspaceGitEnabled', () => {
    const withFlags = (featureFlags: unknown): any => ({
      user: { _id: new ObjectId() },
      partner: { _id: new ObjectId(), key: 'reactory', featureFlags },
    });

    it('is off when the tenant says nothing at all', () => {
      expect(isWorkspaceGitEnabled(withFlags(undefined))).toBe(false);
      expect(isWorkspaceGitEnabled(withFlags([]))).toBe(false);
      expect(isWorkspaceGitEnabled(withFlags(null))).toBe(false);
      expect(isWorkspaceGitEnabled(withFlags('workspace-git'))).toBe(false);
      // No partner, no context.
      expect(isWorkspaceGitEnabled({ user: { _id: new ObjectId() } } as any)).toBe(false);
      expect(isWorkspaceGitEnabled(undefined as any)).toBe(false);
    });

    it('is off for a flag entry that is not on', () => {
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG }]))).toBe(false);
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, value: false }]))).toBe(false);
      expect(
        isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, enabled: false, value: true }])),
      ).toBe(false);
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, value: 'yes' }]))).toBe(false);
      // Another flag being on is not this one being on.
      expect(
        isWorkspaceGitEnabled(withFlags([{ feature: 'core.FormsEngineV5@1.0.0', enabled: true, value: true }])),
      ).toBe(false);
      // The short id is not the FQN: a tenant that configured the id alone is not enabled.
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG_ID, value: true }]))).toBe(false);
    });

    it('is on for each spelling the client also treats as on', () => {
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, enabled: true, value: true }]))).toBe(true);
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, value: true }]))).toBe(true);
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, value: 'true' }]))).toBe(true);
      expect(isWorkspaceGitEnabled(withFlags([{ feature: WORKSPACE_GIT_FLAG, value: 1 }]))).toBe(true);
    });

    it('names the flag the way the platform does — nameSpace.name@version', () => {
      expect(WORKSPACE_GIT_FLAG).toBe('core.WorkspaceGit@1.0.0');
      expect(WORKSPACE_GIT_FLAG_ID).toBe('workspace-git');
    });

    it('is declared in the module definition, with the id the FQN is built from', () => {
      // Read as text: importing the module index pulls in every service and model
      // of the module, and this is a check that the declaration exists and agrees
      // with the constant the code gates on.
      const source = fs.readFileSync(
        path.join(__dirname, '../../../index.ts'),
        'utf8',
      );
      const at = source.indexOf(`id: '${WORKSPACE_GIT_FLAG_ID}'`);
      expect(at).toBeGreaterThan(-1);
      const end = source.indexOf("WorkflowEditorFeatureFlagForm@1.0.0", at);
      const block = source.slice(at, end + 60);
      expect(block).toMatch(/nameSpace: 'core'/);
      expect(block).toMatch(/name: 'WorkspaceGit'/);
      expect(block).toMatch(/version: '1\.0\.0'/);
      expect(block).toMatch(/title:/);
      expect(block).toMatch(/description:/);
      expect(block).toMatch(/permissions:/);
      expect(block).toMatch(/form: 'core\.WorkflowEditorFeatureFlagForm@1\.0\.0'/);
      // The FQN the code gates on is the one the declaration assembles.
      const fqn = `${/nameSpace: '(core)'/.exec(block)?.[1]}.${/name: '([A-Za-z]+)'/.exec(block)?.[1]}@${
        /version: '([0-9.]+)'/.exec(block)?.[1]
      }`;
      expect(fqn).toBe(WORKSPACE_GIT_FLAG);
    });
  });

  describe('assertWorkspaceGitEnabled', () => {
    it('refuses with FEATURE_DISABLED, and says what an administrator changes', () => {
      try {
        assertWorkspaceGitEnabled({ partner: { featureFlags: [] } } as any);
        throw new Error('it did not refuse');
      } catch (error) {
        expect(error).toBeInstanceOf(WorkspaceError);
        const refusal = error as WorkspaceError;
        expect(refusal.code).toBe('FEATURE_DISABLED');
        expect(refusal.message).toMatch(/workspace and git feature is not enabled/i);
        expect(refusal.details).toContain(WORKSPACE_GIT_FLAG);
        expect(refusal.details).toContain(WORKSPACE_GIT_FLAG_ID);
      }
    });

    it('passes when the tenant turned it on', () => {
      expect(() => assertWorkspaceGitEnabled({ partner: { featureFlags: FLAG_ON } } as any)).not.toThrow();
    });
  });

  /* ------------------------------------------------- the gate on the service */

  describe('with the flag off, the service refuses every write and every git call', () => {
    let tmp: string;
    let home: string;
    let workspaceFile: string;
    let savedEnv: Record<string, string | undefined>;
    let service: ReactoryWorkspaceService;
    let offContext: any;
    let onContext: any;
    let audit: { logAuditEvent: jest.Mock };

    const contextFor = (featureFlags: unknown): any => ({
      user: { _id: new ObjectId(), email: 'ann@example.com' },
      partner: { _id: new ObjectId(), key: 'reactory', featureFlags },
      hasRole: jest.fn((role: string) => role === 'USER'),
      getService: jest.fn((id: string) => {
        if (id === 'core.ReactoryAuditService@1.0.0') return audit;
        throw new Error(`no service ${id}`);
      }),
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    });

    beforeAll(() => {
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-feature-flag-')));
      home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, 'app'), { recursive: true });
      fs.mkdirSync(path.join(home, 'notes'), { recursive: true });
      fs.mkdirSync(path.join(home, 'extra'), { recursive: true });
      workspaceFile = path.join(home, 'reactory.code-workspace');
      fs.writeFileSync(
        workspaceFile,
        JSON.stringify({ folders: [{ name: 'App', path: './app' }, { name: 'Notes', path: './notes' }] }, null, 2),
        'utf8',
      );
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

      audit = { logAuditEvent: jest.fn(async () => ({})) };
      offContext = contextFor([]);
      onContext = contextFor(FLAG_ON);

      service = new ReactoryWorkspaceService(
        {} as any,
        offContext,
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

    it('refuses the five git mutations before anything is looked at', async () => {
      // The workspace path does not exist: with the flag checked first the answer
      // is FEATURE_DISABLED, not WORKSPACE_NOT_FOUND.
      const nowhere = path.join(home, 'does-not-exist.code-workspace');

      expect(await rejectionOf(() => service.gitPull(nowhere, 'App'))).toBe('FEATURE_DISABLED');
      expect(await rejectionOf(() => service.gitPush(nowhere, 'App'))).toBe('FEATURE_DISABLED');
      expect(
        await rejectionOf(() => service.gitCreateBranch(nowhere, 'App', { name: 'feature/x' })),
      ).toBe('FEATURE_DISABLED');
      expect(await rejectionOf(() => service.gitCheckout(nowhere, 'App', 'main'))).toBe('FEATURE_DISABLED');
      expect(
        await rejectionOf(() => service.gitDeleteBranch(nowhere, 'App', { name: 'feature/x' })),
      ).toBe('FEATURE_DISABLED');

      // Each refusal is on the audit record, with its code.
      const refusals = audit.logAuditEvent.mock.calls.map((call: any[]) => call[0].metadata);
      expect(refusals).toHaveLength(5);
      refusals.forEach((metadata: any) => {
        expect(metadata).toMatchObject({ outcome: 'refused', code: 'FEATURE_DISABLED' });
      });
      expect(refusals.map((metadata: any) => metadata.subcommand)).toEqual([
        'pull',
        'push',
        'branch-create',
        'checkout',
        'branch-delete',
      ]);
    });

    it('refuses the two git read queries', async () => {
      expect(await rejectionOf(() => service.gitInfo(workspaceFile, 'App'))).toBe('FEATURE_DISABLED');
      expect(await rejectionOf(() => service.gitBranches(workspaceFile, 'App'))).toBe('FEATURE_DISABLED');
    });

    it('refuses the workspace CRUD mutations and leaves the file alone', () => {
      const before = fs.readFileSync(workspaceFile, 'utf8');
      const target = path.join(home, 'new.code-workspace');

      expect(rejection(() => service.create({ name: 'new', path: target }))).toBe('FEATURE_DISABLED');
      expect(rejection(() => service.addFolder(workspaceFile, { path: './app' }))).toBe('FEATURE_DISABLED');
      expect(rejection(() => service.renameFolder(workspaceFile, './notes', 'Renamed'))).toBe('FEATURE_DISABLED');
      expect(rejection(() => service.removeFolder(workspaceFile, './notes'))).toBe('FEATURE_DISABLED');
      expect(rejection(() => service.deleteWorkspace(workspaceFile))).toBe('FEATURE_DISABLED');

      expect(fs.existsSync(target)).toBe(false);
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(before);
      expect(fs.existsSync(path.join(home, 'notes'))).toBe(true);
    });

    it('refuses the four item CRUD mutations and writes nothing inside the folder', () => {
      expect(
        rejection(() => service.createFolder(workspaceFile, 'App', '.', 'created')),
      ).toBe('FEATURE_DISABLED');
      expect(
        rejection(() => service.createFile(workspaceFile, 'App', '.', 'created.txt', 'x')),
      ).toBe('FEATURE_DISABLED');
      expect(
        rejection(() => service.renameItem(workspaceFile, 'Notes', 'notes', 'renamed')),
      ).toBe('FEATURE_DISABLED');
      expect(
        rejection(() => service.deleteItem(workspaceFile, 'Notes', 'notes')),
      ).toBe('FEATURE_DISABLED');

      expect(fs.readdirSync(path.join(home, 'app'))).toEqual([]);
      expect(fs.existsSync(path.join(home, 'notes'))).toBe(true);
    });

    it('still reads the workspace — with no git state at all', async () => {
      const view = await service.readWithGit(workspaceFile);
      expect(view.name).toBe('reactory');
      expect(view.folders.map((folder) => folder.name)).toEqual(['App', 'Notes']);
      expect(view.folders.every((folder) => folder.exists)).toBe(true);
      expect(view.folders.every((folder) => folder.git === null)).toBe(true);
      expect(view.git).toBeNull();
      // The read is not audited as a mutation and no git process is involved.
      expect(audit.logAuditEvent).not.toHaveBeenCalled();
    });

    it('leaves the suggested workspace root available — it is not a write', () => {
      // A desktop install: ~/.reactor/workspaces (D4).
      expect(service.defaultRoot().path).toBe(path.join(home, '.reactor', 'workspaces'));
    });

    it('lets the same calls through once the flag is on', async () => {
      const enabled = new ReactoryWorkspaceService(
        {} as any,
        onContext,
        undefined,
        undefined,
        new GitMutationLimiter({ max: 100, windowMs: 60_000 }),
      );

      // Both of these reach the service's own checks now: the folder is not a
      // repository, which is the answer the flag-off path never got far enough
      // to ask for.
      expect(await rejectionOf(() => enabled.gitBranches(workspaceFile, 'App'))).toBe('NOT_A_GIT_REPO');

      const view = await enabled.addFolder(workspaceFile, { path: './extra' }).folders;
      expect(view.map((folder) => folder.name)).toEqual(['App', 'Notes', 'extra']);
    });
  });
});
