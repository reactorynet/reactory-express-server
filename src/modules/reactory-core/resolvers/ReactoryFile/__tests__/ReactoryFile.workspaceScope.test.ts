import { ObjectId } from 'mongodb';
import ApiError from '@reactory/server-core/exceptions';
import ReactoryFile from '../ReactoryFile';

/**
 * WP-02 / finding F3 — `workspace` scoping at the resolver boundary.
 *
 * The resolver is where the GraphQL `workspace` argument becomes a service call
 * and where `ReactoryOpenFileSession` does its own authorisation. The call
 * shapes for `server` and `user` scope must stay exactly as they were.
 */

interface Fakes {
  fileService: {
    readFileContent: jest.Mock;
    writeFileContent: jest.Mock;
  };
  transportManager: {
    openSession: jest.Mock;
    closeSession: jest.Mock;
    noteLocalWrite: jest.Mock;
    sessionIdFor: jest.Mock;
  };
}

const makeFakes = (): Fakes => ({
  fileService: {
    readFileContent: jest.fn(),
    writeFileContent: jest.fn(),
  },
  transportManager: {
    openSession: jest.fn(),
    closeSession: jest.fn(),
    noteLocalWrite: jest.fn(),
    sessionIdFor: jest.fn(),
  },
});

const makeContext = (fakes: Fakes, roles: string[] = ['USER']): any => ({
  user: { _id: new ObjectId() },
  partner: { _id: new ObjectId(), key: 'reactory' },
  hasRole: jest.fn((r: string) => roles.includes(r)),
  log: jest.fn(),
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
  getService: jest.fn((id: string) => {
    if (id === 'core.ReactoryFileService@1.0.0') return fakes.fileService;
    if (id === 'core.FileSSETransportManager@1.0.0') return fakes.transportManager;
    return null;
  }),
});

const WORKSPACE = '/srv/workspaces/u1/demo.code-workspace';
const FILE = '/opt/projects/demo/README.md';

describe('ReactoryFile resolvers — workspace scope', () => {
  let resolver: any;
  let fakes: Fakes;
  let ctx: any;

  beforeEach(() => {
    resolver = new ReactoryFile();
    fakes = makeFakes();
    ctx = makeContext(fakes);
  });

  describe('ReactoryReadFile', () => {
    it('forwards the workspace descriptor for scope "workspace"', async () => {
      fakes.fileService.readFileContent.mockResolvedValue({
        content: 'x', revision: 'r1', mimetype: 'text/markdown', bytes: 1, modified: new Date(),
      });

      const result = await resolver.readFile(
        {}, { path: FILE, scope: 'workspace', workspace: WORKSPACE }, ctx,
      );

      expect(result.__typename).toBe('ReactoryFileContent');
      expect(fakes.fileService.readFileContent).toHaveBeenCalledWith(FILE, 'workspace', WORKSPACE);
    });

    it('does not pass a workspace descriptor for scope "user"', async () => {
      fakes.fileService.readFileContent.mockResolvedValue({
        content: 'x', revision: 'r1', mimetype: 'text/plain', bytes: 1, modified: new Date(),
      });

      await resolver.readFile(
        {}, { path: 'docs/a.md', scope: 'user', workspace: WORKSPACE }, ctx,
      );

      expect(fakes.fileService.readFileContent).toHaveBeenCalledWith('docs/a.md', 'user');
    });

    it('maps PATH_OUTSIDE_WORKSPACE to ReactoryFileError', async () => {
      fakes.fileService.readFileContent.mockRejectedValue(
        new ApiError('/etc/passwd is outside the folders you may manage', {
          code: 'PATH_OUTSIDE_WORKSPACE',
        }),
      );

      const result = await resolver.readFile(
        {}, { path: '/etc/passwd', scope: 'workspace', workspace: WORKSPACE }, ctx,
      );

      expect(result).toMatchObject({
        __typename: 'ReactoryFileError',
        code: 'PATH_OUTSIDE_WORKSPACE',
        message: '/etc/passwd is outside the folders you may manage',
      });
    });

    it('maps INVALID_PATH (a traversal) to ReactoryFileError', async () => {
      fakes.fileService.readFileContent.mockRejectedValue(
        new ApiError("Path traversal ('..') is not allowed", { code: 'INVALID_PATH' }),
      );

      const result = await resolver.readFile(
        {}, { path: '../secret', scope: 'workspace', workspace: WORKSPACE }, ctx,
      );

      expect(result).toMatchObject({ __typename: 'ReactoryFileError', code: 'INVALID_PATH' });
    });
  });

  describe('ReactoryWriteFile', () => {
    it('forwards the workspace descriptor to writeFileContent and sessionIdFor', async () => {
      fakes.transportManager.sessionIdFor.mockReturnValue('sess-ws');
      fakes.fileService.writeFileContent.mockResolvedValue({
        revision: 'r2', savedAt: new Date(), bytesWritten: 3,
      });

      const result = await resolver.writeFile(
        {}, { input: { path: FILE, content: 'new', scope: 'workspace', workspace: WORKSPACE } }, ctx,
      );

      expect(result.__typename).toBe('ReactoryFileWriteSuccess');
      expect(fakes.transportManager.sessionIdFor).toHaveBeenCalledWith(
        'reactory', FILE, 'workspace', ctx.user, ctx.partner, WORKSPACE,
      );
      expect(fakes.fileService.writeFileContent).toHaveBeenCalledWith(
        FILE, 'new', undefined, false, 'workspace', WORKSPACE,
      );
    });

    it('keeps the five-argument write call for scope "user"', async () => {
      fakes.transportManager.sessionIdFor.mockReturnValue('sess-user');
      fakes.fileService.writeFileContent.mockResolvedValue({
        revision: 'r2', savedAt: new Date(), bytesWritten: 1,
      });

      await resolver.writeFile(
        {}, { input: { path: 'docs/a.md', content: 'x', scope: 'user', workspace: WORKSPACE } }, ctx,
      );

      expect(fakes.transportManager.sessionIdFor).toHaveBeenCalledWith(
        'reactory', 'docs/a.md', 'user', ctx.user, ctx.partner,
      );
      expect(fakes.fileService.writeFileContent).toHaveBeenCalledWith(
        'docs/a.md', 'x', undefined, false, 'user',
      );
    });

    it('does not require ADMIN for a workspace write', async () => {
      ctx = makeContext(fakes, []); // no ADMIN / DEVELOPER
      fakes.transportManager.sessionIdFor.mockReturnValue('sess-ws');
      fakes.fileService.writeFileContent.mockResolvedValue({
        revision: 'r2', savedAt: new Date(), bytesWritten: 1,
      });

      const result = await resolver.writeFile(
        {}, { input: { path: FILE, content: 'x', scope: 'workspace', workspace: WORKSPACE } }, ctx,
      );

      expect(result.__typename).toBe('ReactoryFileWriteSuccess');
    });
  });

  describe('ReactoryOpenFileSession', () => {
    const session = () => ({
      sessionId: 'sess-ws',
      endpoint: '/reactory/files/sse/sess-ws',
      token: 'tok',
      expiry: new Date('2026-04-18T02:00:00.000Z'),
      currentRevision: 'r1',
    });

    it('refuses workspace scope without an authenticated user', async () => {
      ctx.user = null;

      const result = await resolver.openFileSession(
        {}, { path: FILE, scope: 'workspace', workspace: WORKSPACE }, ctx,
      );

      expect(result).toMatchObject({ __typename: 'ReactoryFileError', code: 'ACCESS_DENIED' });
      expect(fakes.transportManager.openSession).not.toHaveBeenCalled();
    });

    it('refuses workspace scope with no workspace argument', async () => {
      const result = await resolver.openFileSession({}, { path: FILE, scope: 'workspace' }, ctx);

      expect(result).toMatchObject({ __typename: 'ReactoryFileError', code: 'INVALID_PATH' });
      expect(fakes.transportManager.openSession).not.toHaveBeenCalled();
    });

    it('refuses workspace scope with a blank workspace argument', async () => {
      const result = await resolver.openFileSession(
        {}, { path: FILE, scope: 'workspace', workspace: '   ' }, ctx,
      );

      expect(result).toMatchObject({ code: 'INVALID_PATH' });
      expect(fakes.transportManager.openSession).not.toHaveBeenCalled();
    });

    it('opens a session and passes the workspace descriptor through', async () => {
      fakes.transportManager.openSession.mockResolvedValue(session());

      const result = await resolver.openFileSession(
        {}, { path: FILE, scope: 'workspace', workspace: WORKSPACE }, ctx,
      );

      expect(result).toMatchObject({ __typename: 'ReactoryFileSession', sessionId: 'sess-ws' });
      expect(fakes.transportManager.openSession).toHaveBeenCalledWith({
        path: FILE,
        user: ctx.user,
        partner: ctx.partner,
        scope: 'workspace',
        workspace: WORKSPACE,
      });
    });

    it('keeps the user-scope open call without a workspace key', async () => {
      fakes.transportManager.openSession.mockResolvedValue(session());

      await resolver.openFileSession({}, { path: 'docs/a.md', scope: 'user' }, ctx);

      expect(fakes.transportManager.openSession).toHaveBeenCalledWith({
        path: 'docs/a.md',
        user: ctx.user,
        partner: ctx.partner,
        scope: 'user',
      });
    });

    it('surfaces a manager PATH_OUTSIDE_WORKSPACE as ReactoryFileError', async () => {
      fakes.transportManager.openSession.mockRejectedValue(
        new ApiError('/etc/passwd is outside the folders you may manage', {
          code: 'PATH_OUTSIDE_WORKSPACE',
        }),
      );

      const result = await resolver.openFileSession(
        {}, { path: '/etc/passwd', scope: 'workspace', workspace: WORKSPACE }, ctx,
      );

      expect(result).toMatchObject({
        __typename: 'ReactoryFileError',
        code: 'PATH_OUTSIDE_WORKSPACE',
      });
    });
  });
});
