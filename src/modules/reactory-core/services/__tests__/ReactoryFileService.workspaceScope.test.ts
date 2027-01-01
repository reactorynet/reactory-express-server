import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import { ReactoryFileService } from '../ReactoryFileService';

/**
 * WP-02 / finding F3 — `scope: "workspace"`.
 *
 * The explorer could already *list* a workspace folder outside the caller's
 * home; content could not be read or written, because that path was confined to
 * the home root. These tests pin the new scope to the workspace file's folder
 * allow-list and prove that nothing outside it — a traversal, a symlink, another
 * user's workspace — is reachable.
 */

const sha256Hex16 = (input: string | Buffer) =>
  crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);

const makeCtx = (roles: string[] = []): any => ({
  user: { _id: new ObjectId() },
  partner: { _id: new ObjectId(), key: 'reactory' },
  hasRole: jest.fn((role: string) => roles.includes(role)),
  log: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

/**
 * Removes a fixture tree depth-first. `fs.rmSync` post-dates this repository's
 * `@types/node`, so using it here would add a typecheck-baseline entry.
 */
const removeTree = (directory: string): void => {
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

const ENV_KEYS = [
  'APP_DATA_ROOT',
  'IS_DESKTOP_INSTALL',
  'REACTOR_HOME_PATH',
  'REACTOR_DESKTOP_ROOT',
  'REACTOR_WORKSPACE_ROOT',
] as const;

describe('ReactoryFileService — workspace scope', () => {
  const originalEnv: Record<string, string | undefined> = {};
  let tmp: string;
  let appData: string;
  let workspaceRoot: string;
  let projectDir: string;
  let outsideDir: string;
  let ownerCtx: any;
  let otherCtx: any;
  let homeDir: string;
  let workspaceFile: string;
  let otherWorkspaceFile: string;

  const makeService = (ctx: any) => new ReactoryFileService({}, ctx);

  beforeEach(() => {
    ENV_KEYS.forEach((key) => { originalEnv[key] = process.env[key]; });

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rfs-ws-'));
    appData = path.join(tmp, 'app-data');
    workspaceRoot = path.join(tmp, 'workspace-root');
    projectDir = path.join(tmp, 'projects', 'demo');
    outsideDir = path.join(tmp, 'projects', 'outside');

    process.env.APP_DATA_ROOT = appData;
    // The hosted layout is the one that was broken: home under APP_DATA_ROOT,
    // workspace root elsewhere (decision D2).
    delete process.env.IS_DESKTOP_INSTALL;
    delete process.env.REACTOR_HOME_PATH;
    delete process.env.REACTOR_DESKTOP_ROOT;
    process.env.REACTOR_WORKSPACE_ROOT = workspaceRoot;

    ownerCtx = makeCtx(); // no ADMIN / DEVELOPER
    otherCtx = makeCtx();

    homeDir = path.join(
      appData, 'profiles', ownerCtx.user._id.toString(),
      'files', ownerCtx.partner._id.toString(), 'home',
    );
    fs.mkdirSync(path.join(homeDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'docs', 'note.md'), '# in home');

    // The workspace folder: outside home and outside APP_DATA_ROOT.
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'README.md'), '# demo workspace');
    fs.writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export const a = 1;\n');

    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top secret');
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top secret');

    // A symlink planted inside the allowed folder that leaves it.
    fs.symlinkSync(outsideDir, path.join(projectDir, 'escape'));
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(projectDir, 'escape.txt'));

    workspaceFile = path.join(workspaceRoot, ownerCtx.user._id.toString(), 'demo.code-workspace');
    fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
    fs.writeFileSync(
      workspaceFile,
      `{\n  // written by hand, in the dialect VS Code emits\n  "folders": [\n    { "name": "Demo", "path": ${JSON.stringify(projectDir)} },\n  ],\n  "settings": {},\n}\n`,
    );

    otherWorkspaceFile = path.join(workspaceRoot, otherCtx.user._id.toString(), 'other.code-workspace');
    fs.mkdirSync(path.dirname(otherWorkspaceFile), { recursive: true });
    fs.writeFileSync(
      otherWorkspaceFile,
      `{ "folders": [ { "name": "Demo", "path": ${JSON.stringify(projectDir)} } ] }\n`,
    );
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    });
    removeTree(tmp);
  });

  describe('acceptance 1 — a workspace folder outside home is readable and writable', () => {
    it('reads a file inside a workspace folder outside home', async () => {
      const result = await makeService(ownerCtx)
        .readFileContent(path.join(projectDir, 'README.md'), 'workspace', workspaceFile);

      expect(result.content).toBe('# demo workspace');
      expect(result.revision).toBe(sha256Hex16('# demo workspace'));
      expect(result.mimetype).toBe('text/markdown');
      expect(result.bytes).toBe(16);
    });

    it('does not require ADMIN or DEVELOPER', async () => {
      expect(ownerCtx.hasRole('ADMIN')).toBe(false);
      const result = await makeService(ownerCtx)
        .readFileContent(path.join(projectDir, 'src', 'index.ts'), 'workspace', workspaceFile);

      expect(result.content).toBe('export const a = 1;\n');
    });

    it('writes a file inside a workspace folder outside home, and reads it back', async () => {
      const target = path.join(projectDir, 'src', 'gen.ts');
      const svc = makeService(ownerCtx);

      const written = await svc.writeFileContent(target, 'export const b = 2;\n', undefined, false, 'workspace', workspaceFile);

      expect(fs.readFileSync(target, 'utf-8')).toBe('export const b = 2;\n');
      expect(written.revision).toBe(sha256Hex16('export const b = 2;\n'));
      expect((await svc.readFileContent(target, 'workspace', workspaceFile)).content)
        .toBe('export const b = 2;\n');
    });

    it('creates missing parent folders inside the workspace folder', async () => {
      const target = path.join(projectDir, 'deep', 'nested', 'new.md');

      await makeService(ownerCtx).writeFileContent(target, 'hi', undefined, false, 'workspace', workspaceFile);

      expect(fs.readFileSync(target, 'utf-8')).toBe('hi');
    });

    it('honours baseRevision in workspace scope (STALE_REVISION, then force)', async () => {
      const target = path.join(projectDir, 'README.md');
      const svc = makeService(ownerCtx);
      const rev0 = (await svc.readFileContent(target, 'workspace', workspaceFile)).revision;

      fs.writeFileSync(target, 'intervening');

      await expect(
        svc.writeFileContent(target, 'clobber', rev0, false, 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'STALE_REVISION' } });

      const forced = await svc.writeFileContent(target, 'clobber', rev0, true, 'workspace', workspaceFile);
      expect(fs.readFileSync(target, 'utf-8')).toBe('clobber');
      expect(forced.revision).toBe(sha256Hex16('clobber'));
    });

    it('resolves a relative path against the first folder the workspace lists', async () => {
      const result = await makeService(ownerCtx)
        .readFileContent('README.md', 'workspace', workspaceFile);

      expect(result.content).toBe('# demo workspace');
    });

    it('resolveScopedPath returns the canonical absolute path for a workspace file', async () => {
      const resolved = makeService(ownerCtx).resolveScopedPath(
        path.join(projectDir, 'README.md'), 'workspace', workspaceFile,
      );

      expect(resolved).toBe(fs.realpathSync(path.join(projectDir, 'README.md')));
    });

    it('accepts the workspace folder itself as a candidate', async () => {
      const resolved = makeService(ownerCtx).resolveScopedPath(projectDir, 'workspace', workspaceFile);

      expect(resolved).toBe(fs.realpathSync(projectDir));
    });
  });

  describe('acceptance 2 — nothing outside the workspace folders is reachable', () => {
    it('refuses a path outside every workspace folder with PATH_OUTSIDE_WORKSPACE', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(tmp, 'secret.txt'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it('refuses a sibling of the workspace folder with PATH_OUTSIDE_WORKSPACE', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(outsideDir, 'secret.txt'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it('refuses a write outside the workspace folders and creates nothing', async () => {
      const target = path.join(outsideDir, 'planted.txt');

      await expect(
        makeService(ownerCtx).writeFileContent(target, 'x', undefined, false, 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });

      expect(fs.existsSync(target)).toBe(false);
    });

    it('refuses a relative ".." traversal with INVALID_PATH and reads nothing', async () => {
      await expect(
        makeService(ownerCtx).readFileContent('../outside/secret.txt', 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });
    });

    it('refuses an absolute path written with ".." segments with INVALID_PATH', async () => {
      // Spelled as a string, so the `..` reaches the guard before it can be
      // collapsed away — an attempt is reported as an attempt.
      await expect(
        makeService(ownerCtx)
          .readFileContent(`${projectDir}/../outside/secret.txt`, 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });
    });

    it('refuses an absolute path whose ".." was already normalised, with PATH_OUTSIDE_WORKSPACE', async () => {
      // `path.join` collapsed the `..` before the call, so this is simply a path
      // outside the workspace folders. Either way it is refused, and nothing is read.
      await expect(
        makeService(ownerCtx)
          .readFileContent(path.join(projectDir, '..', 'outside', 'secret.txt'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it('refuses a symlinked directory that escapes the folder', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'escape', 'secret.txt'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it('refuses a symlinked file that escapes the folder', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'escape.txt'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it('refuses a write through a symlink that escapes', async () => {
      await expect(
        makeService(ownerCtx).writeFileContent(
          path.join(projectDir, 'escape', 'planted.txt'), 'x', undefined, false, 'workspace', workspaceFile,
        ),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });

      expect(fs.existsSync(path.join(outsideDir, 'planted.txt'))).toBe(false);
    });

    it('fails closed when the workspace lists no folders', async () => {
      const empty = path.join(workspaceRoot, ownerCtx.user._id.toString(), 'empty.code-workspace');
      fs.writeFileSync(empty, '{ "folders": [] }\n');

      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'README.md'), 'workspace', empty),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });
  });

  describe('acceptance 3 — another user cannot use the workspace', () => {
    it("refuses the other user naming the owner's workspace file", async () => {
      await expect(
        makeService(otherCtx).readFileContent(path.join(projectDir, 'README.md'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it("refuses the other user writing through the owner's workspace file", async () => {
      const target = path.join(projectDir, 'src', 'intruder.ts');

      await expect(
        makeService(otherCtx).writeFileContent(target, 'x', undefined, false, 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });

      expect(fs.existsSync(target)).toBe(false);
    });

    it('refuses a workspace file planted outside every root', async () => {
      const planted = path.join(tmp, 'secret.code-workspace');
      fs.writeFileSync(planted, `{ "folders": [ { "path": ${JSON.stringify(outsideDir)} } ] }`);

      await expect(
        makeService(ownerCtx).readFileContent(path.join(outsideDir, 'secret.txt'), 'workspace', planted),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it("refuses a workspace file inside the other user's own workspace root", async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'README.md'), 'workspace', otherWorkspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });
    });

    it('the other user may use their own workspace file, which lists the same folder', async () => {
      const result = await makeService(otherCtx)
        .readFileContent(path.join(projectDir, 'README.md'), 'workspace', otherWorkspaceFile);

      expect(result.content).toBe('# demo workspace');
    });

    it('refuses a workspace file that does not exist with WORKSPACE_NOT_FOUND', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(
          path.join(projectDir, 'README.md'),
          'workspace',
          path.join(workspaceRoot, ownerCtx.user._id.toString(), 'nope.code-workspace'),
        ),
      ).rejects.toMatchObject({ meta: { code: 'WORKSPACE_NOT_FOUND' } });
    });

    it('refuses a file that is not a workspace with WORKSPACE_INVALID', async () => {
      const notAWorkspace = path.join(workspaceRoot, ownerCtx.user._id.toString(), 'broken.code-workspace');
      fs.writeFileSync(notAWorkspace, 'not json at all');

      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'README.md'), 'workspace', notAWorkspace),
      ).rejects.toMatchObject({ meta: { code: 'WORKSPACE_INVALID' } });
    });
  });

  describe('arguments and authentication', () => {
    it('refuses scope "workspace" with no workspace argument (never defaults)', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'README.md'), 'workspace'),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });
    });

    it('refuses a blank workspace argument', async () => {
      await expect(
        makeService(ownerCtx).writeFileContent(
          path.join(projectDir, 'README.md'), 'x', undefined, false, 'workspace', '   ',
        ),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });
    });

    it('refuses an unauthenticated caller with ACCESS_DENIED', async () => {
      const anon = makeCtx();
      anon.user = null;

      await expect(
        makeService(anon).readFileContent(path.join(projectDir, 'README.md'), 'workspace', workspaceFile),
      ).rejects.toMatchObject({ meta: { code: 'ACCESS_DENIED' } });
    });

    it('refuses traversal in the workspace descriptor path itself', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(
          path.join(projectDir, 'README.md'), 'workspace', '../../etc/passwd',
        ),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });
    });
  });

  describe('regression — server and user scopes are unchanged', () => {
    it('server scope still requires ADMIN or DEVELOPER', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'README.md'), 'server'),
      ).rejects.toMatchObject({ meta: { code: 'ACCESS_DENIED' } });
    });

    it('user scope cannot reach the workspace folder (it stays home-confined)', async () => {
      await expect(
        makeService(ownerCtx).readFileContent(path.join(projectDir, 'README.md'), 'user'),
      ).rejects.toMatchObject({ meta: { code: 'FILE_NOT_FOUND' } });
    });

    it('user scope still reads the home folder', async () => {
      const result = await makeService(ownerCtx).readFileContent('docs/note.md', 'user');

      expect(result.content).toBe('# in home');
    });
  });
});
