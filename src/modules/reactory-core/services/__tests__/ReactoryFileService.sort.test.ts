import os from 'os';
import fs from 'fs';
import path from 'path';
import { ObjectId } from 'mongodb';

// The real logger opens a log file under APP_DATA_ROOT, which here is the temp
// directory each test deletes, leaving open handles and ENOENT errors behind.
jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

const makeCtx = (roles: string[] = ['USER']): any => ({
  user: { _id: new ObjectId() },
  partner: { _id: new ObjectId(), key: 'reactory' },
  hasRole: jest.fn((role: string) => roles.includes(role)),
  log: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

describe('ReactoryFileService — alphabetical directory listings', () => {
  let ctx: any;
  let tmpRoot: string;
  let homeRoot: string;
  let ReactoryFileService: new (...args: any[]) => {
    getUserFiles: (
      userId: any,
      rootPath?: string,
      options?: Record<string, any>
    ) => {
      files: Array<{ filename?: string; alias?: string }>;
      folders: Array<{ name: string; path: string }>;
    };
  };
  let originalEnv: {
    APP_DATA_ROOT: string | undefined;
    IS_DESKTOP_INSTALL: string | undefined;
    REACTOR_HOME_PATH: string | undefined;
    REACTOR_DESKTOP_ROOT: string | undefined;
  };

  const restoreEnv = () => {
    const entries = Object.entries(originalEnv) as Array<[string, string | undefined]>;
    entries.forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  };

  beforeEach(() => {
    originalEnv = {
      APP_DATA_ROOT: process.env.APP_DATA_ROOT,
      IS_DESKTOP_INSTALL: process.env.IS_DESKTOP_INSTALL,
      REACTOR_HOME_PATH: process.env.REACTOR_HOME_PATH,
      REACTOR_DESKTOP_ROOT: process.env.REACTOR_DESKTOP_ROOT,
    };
    delete process.env.IS_DESKTOP_INSTALL;
    delete process.env.REACTOR_HOME_PATH;
    delete process.env.REACTOR_DESKTOP_ROOT;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rfs-sort-'));
    // APP_DATA_ROOT is destructured at module load, so it must be set before
    // requiring the service.
    process.env.APP_DATA_ROOT = tmpRoot;

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      ReactoryFileService = require('../ReactoryFileService').ReactoryFileService;
    });

    ctx = makeCtx(['USER']);

    // Build the user home folder the service resolves to.
    homeRoot = path.join(
      tmpRoot,
      'profiles',
      ctx.user._id.toString(),
      'files',
      ctx.partner._id.toString(),
      'home'
    );

    // Create entries in an order that is deliberately not alphabetical, so
    // the assertion is independent of whatever readdirSync happens to return.
    const folderNames = [
      'sierra-scripts',
      'zulu-backfill',
      'charlie-gateway',
      'tango-proto-files',
      'delta-resource-manager',
      'delta-tf-cloudwatch',
    ];
    fs.mkdirSync(homeRoot, { recursive: true });
    folderNames.forEach(name => fs.mkdirSync(path.join(homeRoot, name)));

    ['zebra.md', 'Alpha.md', 'middle.md'].forEach(name =>
      fs.writeFileSync(path.join(homeRoot, name), `# ${name}`)
    );
  });

  afterEach(() => {
    // `fs.rmSync` is not in this repo's older @types/node; use the same
    // guarded access the surrounding suites effectively rely on.
    const removeDir = (fs as unknown as {
      rmSync: (p: string, opts: { recursive: boolean; force: boolean }) => void;
    }).rmSync;
    removeDir(tmpRoot, { recursive: true, force: true });
    restoreEnv();
  });

  it('returns folders sorted case-insensitively A–Z', () => {
    const service = new ReactoryFileService({}, ctx);
    const result = service.getUserFiles(ctx.user._id, '/');

    expect(result.folders.map((f: { name: string }) => f.name)).toEqual([
      'charlie-gateway',
      'delta-resource-manager',
      'delta-tf-cloudwatch',
      'sierra-scripts',
      'tango-proto-files',
      'zulu-backfill',
    ]);
  });

  it('returns files sorted case-insensitively A–Z', () => {
    const service = new ReactoryFileService({}, ctx);
    const result = service.getUserFiles(ctx.user._id, '/');

    expect(result.files.map((f: { filename?: string }) => f.filename)).toEqual([
      'Alpha.md',
      'middle.md',
      'zebra.md',
    ]);
  });

  it('sorts children of a nested directory', () => {
    const nested = path.join(homeRoot, 'Team-Engineering');
    fs.mkdirSync(nested, { recursive: true });
    ['tango-proto-files', 'charlie-gateway', 'zulu-backfill'].forEach(name =>
      fs.mkdirSync(path.join(nested, name))
    );

    const service = new ReactoryFileService({}, ctx);
    const result = service.getUserFiles(ctx.user._id, '/Team-Engineering');

    expect(result.folders.map((f: { name: string }) => f.name)).toEqual([
      'charlie-gateway',
      'tango-proto-files',
      'zulu-backfill',
    ]);
  });

  it('orders names the collator treats as equal by code unit', () => {
    const nested = path.join(homeRoot, 'accents');
    fs.mkdirSync(nested, { recursive: true });
    ['résumé.md', 'resume.md'].forEach(name =>
      fs.writeFileSync(path.join(nested, name), `# ${name}`)
    );

    const service = new ReactoryFileService({}, ctx);
    const result = service.getUserFiles(ctx.user._id, '/accents');

    expect(result.files.map((f: { filename?: string }) => f.filename)).toEqual([
      'resume.md',
      'résumé.md',
    ]);
  });

  it('keeps workspace root folders in the order the workspace file lists them', () => {
    ['server', 'client', 'docs'].forEach(name => fs.mkdirSync(path.join(tmpRoot, name)));
    const workspaceFile = path.join(tmpRoot, 'project.code-workspace');
    fs.writeFileSync(
      workspaceFile,
      JSON.stringify({ folders: [{ path: 'server' }, { path: 'client' }, { path: 'docs' }] }),
      'utf8'
    );

    const service = new ReactoryFileService({}, ctx);
    const result = service.getUserFiles(ctx.user._id, '/', { workspace: workspaceFile });

    expect(result.folders.map((f: { name: string }) => f.name)).toEqual([
      'server',
      'client',
      'docs',
    ]);
  });
});