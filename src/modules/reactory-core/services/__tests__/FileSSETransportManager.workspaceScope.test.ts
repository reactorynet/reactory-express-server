import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { ObjectId } from 'mongodb';

jest.mock('chokidar');
import chokidar from 'chokidar';

import { FileSSETransportManager } from '../FileSSETransportManager';
import { ReactoryFileService } from '../ReactoryFileService';

/**
 * WP-02 / finding F3 — the SSE channel for `scope: "workspace"`.
 *
 * Opening a session, saving through the file service and reloading is the loop
 * the `<File />` editor runs. The session id is derived from the resolved
 * absolute path, so the transport manager must resolve a workspace path exactly
 * as the file service does — through the workspace's folder allow-list.
 */

const sha256Hex16 = (input: string | Buffer) =>
  crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);

class MockWatcher extends EventEmitter {
  closed = false;
  close = jest.fn().mockImplementation(async () => { this.closed = true; });
}

class MockResponse extends EventEmitter {
  _writes: string[] = [];
  _ended = false;
  headers: Record<string, string> = {};
  setHeader(k: string, v: string) { this.headers[k] = v; }
  flushHeaders = jest.fn();
  write(chunk: string) { this._writes.push(chunk); return true; }
  end() { this._ended = true; this.emit('close'); }
  sseEvents(): Array<{ event: string; data: any }> {
    const events: Array<{ event: string; data: any }> = [];
    for (const chunk of this._writes) {
      const match = chunk.match(/^event: (\w+)\ndata: (.+)\n\n$/m);
      if (match) events.push({ event: match[1], data: JSON.parse(match[2]) });
    }
    return events;
  }
}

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

const makeCtx = (): any => ({
  user: { _id: new ObjectId() },
  partner: { _id: new ObjectId(), key: 'reactory' },
  hasRole: jest.fn(() => false),
  log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
});

describe('FileSSETransportManager — workspace scope', () => {
  const originalEnv: Record<string, string | undefined> = {};
  let tmp: string;
  let workspaceRoot: string;
  let projectDir: string;
  let outsideDir: string;
  let workspaceFile: string;
  let filePath: string;
  let watchers: MockWatcher[];
  let manager: FileSSETransportManager;
  let context: any;
  let otherUser: any;

  const openWorkspace = (overrides: Record<string, any> = {}) => manager.openSession({
    path: filePath,
    user: context.user,
    partner: context.partner,
    scope: 'workspace',
    workspace: workspaceFile,
    ...overrides,
  });

  beforeEach(() => {
    ENV_KEYS.forEach((key) => { originalEnv[key] = process.env[key]; });
    jest.useRealTimers();

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fsse-ws-'));
    workspaceRoot = path.join(tmp, 'workspace-root');
    projectDir = path.join(tmp, 'projects', 'demo');
    outsideDir = path.join(tmp, 'projects', 'outside');

    process.env.APP_DATA_ROOT = path.join(tmp, 'app-data');
    delete process.env.IS_DESKTOP_INSTALL;
    delete process.env.REACTOR_HOME_PATH;
    delete process.env.REACTOR_DESKTOP_ROOT;
    process.env.REACTOR_WORKSPACE_ROOT = workspaceRoot;

    context = makeCtx();
    otherUser = { _id: new ObjectId() };

    fs.mkdirSync(projectDir, { recursive: true });
    filePath = path.join(projectDir, 'README.md');
    fs.writeFileSync(filePath, '# demo workspace');

    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top secret');
    fs.symlinkSync(outsideDir, path.join(projectDir, 'escape'));

    workspaceFile = path.join(workspaceRoot, context.user._id.toString(), 'demo.code-workspace');
    fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
    fs.writeFileSync(
      workspaceFile,
      `{ "folders": [ { "name": "Demo", "path": ${JSON.stringify(projectDir)} } ] }\n`,
    );

    watchers = [];
    (chokidar.watch as jest.Mock).mockImplementation(() => {
      const w = new MockWatcher();
      watchers.push(w);
      return w as any;
    });

    manager = new FileSSETransportManager({}, context);
  });

  afterEach(async () => {
    await manager.shutdown();
    jest.useRealTimers();
    removeTree(tmp);
    ENV_KEYS.forEach((key) => {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    });
    (chokidar.watch as jest.Mock).mockReset();
  });

  describe('opening a session', () => {
    it('opens a session for a workspace file outside home', async () => {
      const session = await openWorkspace();

      expect(session.sessionId).toMatch(/^[0-9a-f]{16}$/);
      expect(session.endpoint).toBe(`/reactory/files/sse/${session.sessionId}`);
      expect(session.currentRevision).toBe(sha256Hex16('# demo workspace'));
      expect(watchers.length).toBe(1);
    });

    it('derives the same session id from sessionIdFor (what ReactoryWriteFile looks up)', async () => {
      const session = await openWorkspace();

      const derived = manager.sessionIdFor(
        context.partner.key, filePath, 'workspace', context.user, context.partner, workspaceFile,
      );

      expect(derived).toBe(session.sessionId);
    });

    it('gives a workspace file a session id of its own (path canonicalised)', async () => {
      const session = await openWorkspace();

      // The session id is the hash of the canonical absolute path; an
      // un-canonicalised request for the same file must land on the same id.
      expect(manager.sessionIdFor(
        context.partner.key, path.join(projectDir, '.', 'README.md'), 'workspace',
        context.user, context.partner, workspaceFile,
      )).toBe(session.sessionId);
    });
  });

  describe('open → save → reload', () => {
    it('reloads the new revision after a save through the file service', async () => {
      const opened = await openWorkspace();
      expect(opened.currentRevision).toBe(sha256Hex16('# demo workspace'));

      const svc = new ReactoryFileService({}, context);
      await svc.writeFileContent(filePath, '# saved', opened.currentRevision, false, 'workspace', workspaceFile);

      await manager.closeSession(opened.sessionId);
      const reopened = await openWorkspace();

      expect(reopened.currentRevision).toBe(sha256Hex16('# saved'));
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('# saved');
    });

    it('attaching a transport emits `opened` with the current revision', async () => {
      const session = await openWorkspace();
      const res = new MockResponse();

      await manager.attachTransport(session.sessionId, session.token, res as any);

      const events = res.sseEvents();
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].event).toBe('opened');
      expect(events[0].data.revision).toBe(sha256Hex16('# demo workspace'));
    });

    it('broadcasts file_changed with the new revision when the file changes on disk', async () => {
      const session = await openWorkspace();
      const res = new MockResponse();
      await manager.attachTransport(session.sessionId, session.token, res as any);

      fs.writeFileSync(filePath, '# changed elsewhere');
      watchers[0].emit('change', filePath);

      const changed = res.sseEvents().find((e) => e.event === 'file_changed');
      expect(changed).toBeDefined();
      expect(changed.data.revision).toBe(sha256Hex16('# changed elsewhere'));
    });

    it('suppresses the originator own echo after noteLocalWrite', async () => {
      const session = await openWorkspace();
      const res = new MockResponse();
      await manager.attachTransport(session.sessionId, session.token, res as any);

      fs.writeFileSync(filePath, '# my own save');
      manager.noteLocalWrite(session.sessionId, sha256Hex16('# my own save'));
      watchers[0].emit('change', filePath);

      expect(res.sseEvents().find((e) => e.event === 'file_changed')).toBeUndefined();
    });

    it('closeSession ends the session and its watcher', async () => {
      const session = await openWorkspace();

      await manager.closeSession(session.sessionId);

      expect(watchers[0].closed).toBe(true);
      await expect(
        manager.attachTransport(session.sessionId, session.token, new MockResponse() as any),
      ).rejects.toMatchObject({ meta: { code: 'UNKNOWN_SESSION' } });
    });
  });

  describe('confinement', () => {
    it('refuses a path outside the workspace folders and opens no watcher', async () => {
      await expect(
        openWorkspace({ path: path.join(outsideDir, 'secret.txt') }),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });

      expect(watchers.length).toBe(0);
    });

    it('refuses a symlink that escapes the workspace folder', async () => {
      await expect(
        openWorkspace({ path: path.join(projectDir, 'escape', 'secret.txt') }),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });

      expect(watchers.length).toBe(0);
    });

    it('refuses ".." traversal with INVALID_PATH', async () => {
      await expect(
        openWorkspace({ path: '../outside/secret.txt' }),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });

      expect(watchers.length).toBe(0);
    });

    it("refuses another user opening a session on the owner's workspace", async () => {
      await expect(
        openWorkspace({ user: otherUser }),
      ).rejects.toMatchObject({ meta: { code: 'PATH_OUTSIDE_WORKSPACE' } });

      expect(watchers.length).toBe(0);
    });

    it('refuses workspace scope with no workspace argument', async () => {
      await expect(
        openWorkspace({ workspace: undefined }),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });

      expect(watchers.length).toBe(0);
    });

    it('refuses sessionIdFor on a path outside the workspace', () => {
      expect(() => manager.sessionIdFor(
        context.partner.key, path.join(outsideDir, 'secret.txt'), 'workspace',
        context.user, context.partner, workspaceFile,
      )).toThrow(/outside the folders you may manage/);
    });
  });

  describe('regression — the server scope path is unchanged', () => {
    it('still opens a session under APP_DATA_ROOT', async () => {
      const appFile = path.join(process.env.APP_DATA_ROOT, 'files', 'a.txt');
      fs.mkdirSync(path.dirname(appFile), { recursive: true });
      fs.writeFileSync(appFile, 'hello');

      const session = await manager.openSession({
        path: 'files/a.txt',
        user: context.user,
        partner: context.partner,
      });

      expect(session.currentRevision).toBe(sha256Hex16('hello'));
    });

    it('still refuses to escape APP_DATA_ROOT', async () => {
      await expect(
        manager.openSession({
          path: path.join(outsideDir, 'secret.txt'),
          user: context.user,
          partner: context.partner,
        }),
      ).rejects.toMatchObject({ meta: { code: 'INVALID_PATH' } });
    });
  });
});
