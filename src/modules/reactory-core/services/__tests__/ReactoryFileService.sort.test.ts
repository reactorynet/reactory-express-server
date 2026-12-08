import os from 'os';
import fs from 'fs';
import path from 'path';
import { ObjectId } from 'mongodb';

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
      'sre-automated-scripts',
      'ztp-dynamic-backfill',
      'compliance-gateway',
      'treasury-protobuf-files',
      'devops-resource-manager',
      'devops-tf-aws-cloudwatch',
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
      'compliance-gateway',
      'devops-resource-manager',
      'devops-tf-aws-cloudwatch',
      'sre-automated-scripts',
      'treasury-protobuf-files',
      'ztp-dynamic-backfill',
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
    const nested = path.join(homeRoot, 'Zepz-Engineering');
    fs.mkdirSync(nested, { recursive: true });
    ['treasury-protobuf-files', 'compliance-gateway', 'ztp-dynamic-backfill'].forEach(name =>
      fs.mkdirSync(path.join(nested, name))
    );

    const service = new ReactoryFileService({}, ctx);
    const result = service.getUserFiles(ctx.user._id, '/Zepz-Engineering');

    expect(result.folders.map((f: { name: string }) => f.name)).toEqual([
      'compliance-gateway',
      'treasury-protobuf-files',
      'ztp-dynamic-backfill',
    ]);
  });
});