import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import { ReactoryWorkspaceService, isUnderAppDataRoot, resolveWorkspaceRoot } from '../index';
import { WorkspaceError, parseWorkspaceFile, scanWorkspace } from '../workspaceFile';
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

/** Everything outside the `folders` array value, as one string to compare. */
const outsideFolders = (text: string): string => {
  const span = scanWorkspace(text).folders;
  if (!span) throw new Error('no folders array in the document');
  return `${text.slice(0, span.start)}⁞${text.slice(span.end)}`;
};

const rejection = (run: () => unknown): string => {
  try {
    run();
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

/**
 * A workspace in the shape the repo's own `reactory-*.code-workspace` files use:
 * folders + settings + extensions, plus what a round trip would destroy — a `//`
 * header, a `/* *​/` comment, a trailing comma and a non-alphabetical order.
 */
const FIXTURE = `{
  // Reactory workspace — hand edited, keep the comments.
  /* the client comes second on purpose */
  "folders": [
    {
      "name": "🛠️ Server",
      "path": "./server"
    },
    {
      "name": "📱 Client",
      "path": "./client"
    },
    {
      "name": "📚 Docs",
      "path": "/opt/docs"
    },
  ],
  "settings": {
    "git.autofetch": true, // keep this too
    "editor.tabSize": 2,
  },
  "extensions": {
    "recommendations": ["eamodio.gitlens"]
  },
}
`;

/**
 * Removes a fixture tree depth-first. `fs.rmSync` post-dates this repository's
 * `@types/node`, so using it would add a typecheck-baseline entry for a helper.
 */
const removeTree = (directory: string): void => {
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

describe('ReactoryWorkspaceService', () => {
  let tmp: string;
  let home: string;
  let outside: string;
  let serverDir: string;
  let clientDir: string;
  let docsDir: string;
  let workspaceFile: string;
  let context: any;
  let service: ReactoryWorkspaceService;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    ENV_KEYS.forEach((key) => {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    });

    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-service-')));
    home = path.join(tmp, 'home');
    outside = path.join(tmp, 'outside');
    serverDir = path.join(home, 'server');
    clientDir = path.join(home, 'client');
    docsDir = path.join(home, 'docs');
    [serverDir, clientDir, docsDir, outside].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    // Desktop layout: the home root is the user's own folder.
    process.env.IS_DESKTOP_INSTALL = 'true';
    process.env.REACTOR_HOME_PATH = home;
    process.env.APP_DATA_ROOT = path.join(tmp, 'app-data');

    workspaceFile = path.join(home, 'reactory.code-workspace');
    fs.writeFileSync(workspaceFile, FIXTURE, 'utf8');

    context = makeContext();
    service = new ReactoryWorkspaceService({} as any, context);
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
    removeTree(tmp);
  });

  /* -------------------------------------------------------------- reading */

  describe('read', () => {
    it('reads a commented workspace: name, folders in file order, resolved paths', () => {
      const workspace = service.read(workspaceFile);

      expect(workspace.__typename).toBe('ReactoryWorkspace');
      expect(workspace.id).toBe(workspaceFile);
      expect(workspace.path).toBe(workspaceFile);
      expect(workspace.name).toBe('reactory');
      expect(workspace.git).toBeNull();

      expect(workspace.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', '📱 Client', '📚 Docs']);
      expect(workspace.folders.map((folder) => folder.path)).toEqual([
        serverDir,
        clientDir,
        '/opt/docs',
      ]);
      expect(workspace.folders[0].relativePath).toBe('server');
      expect(workspace.folders[1].relativePath).toBe('client');
      // /opt/docs is nowhere near the temp home, so its relative path walks up.
      expect(workspace.folders[2].relativePath.startsWith('..')).toBe(true);
      expect(workspace.folders[2].relativePath.endsWith('/opt/docs')).toBe(true);
      expect(workspace.folders.map((folder) => folder.exists)).toEqual([true, true, false]);
    });

    it('falls back to the folder name when the entry has no name', () => {
      fs.writeFileSync(workspaceFile, '{ "folders": [{ "path": "./server" }] }');

      expect(service.read(workspaceFile).folders[0].name).toBe('server');
    });

    it('reads a workspace relative to the user home root', () => {
      expect(service.read('reactory.code-workspace').path).toBe(workspaceFile);
    });

    it('refuses a path with no workspace file there', () => {
      expect(rejection(() => service.read(path.join(home, 'nope.code-workspace')))).toBe('WORKSPACE_NOT_FOUND');
    });

    it('refuses a file that is not valid JSONC', () => {
      fs.writeFileSync(workspaceFile, '{ "folders": [ ');

      expect(rejection(() => service.read(workspaceFile))).toBe('WORKSPACE_INVALID');
    });

    it('needs a signed-in user', () => {
      const anonymous = new ReactoryWorkspaceService({} as any, { ...context, user: undefined } as any);

      expect(rejection(() => anonymous.read(workspaceFile))).toBe('INVALID_PATH');
    });

    it('reports a folder that is a symlink out of the roots as not usable', () => {
      fs.symlinkSync(outside, path.join(home, 'linked'));
      fs.writeFileSync(workspaceFile, '{ "folders": [{ "path": "./linked" }] }');

      expect(service.read(workspaceFile).folders[0].exists).toBe(false);
    });
  });

  /* ------------------------------------------- acceptance criterion 1 + 6 */

  describe('round trip', () => {
    it('round-trips create → read → add folder → remove folder → read, leaving everything outside folders identical', () => {
      const created = service.create({
        name: 'round-trip',
        path: home,
        folders: [
          { name: 'Server', path: serverDir },
          { name: 'Client', path: clientDir },
        ],
      });
      expect(created.path).toBe(path.join(home, 'round-trip.code-workspace'));
      expect(created.name).toBe('round-trip');
      expect(created.folders.map((folder) => folder.name)).toEqual(['Server', 'Client']);

      const read1 = service.read(created.path);
      expect(read1.folders.map((folder) => folder.path)).toEqual([serverDir, clientDir]);

      // The user opens the file in VS Code and adds a header, settings and
      // extensions — the bytes an edit must not disturb.
      const annotated = `{
  // hand written header
  "folders": [
    {
      "name": "Server",
      "path": "./server"
    },
    {
      "name": "Client",
      "path": "./client"
    }
  ],
  "settings": { "git.autofetch": true }, // and a trailing note
  "extensions": { "recommendations": ["eamodio.gitlens"] }
}
`;
      fs.writeFileSync(created.path, annotated, 'utf8');

      const added = service.addFolder(created.path, { name: 'Docs', path: docsDir });
      expect(added.folders.map((folder) => folder.name)).toEqual(['Server', 'Client', 'Docs']);
      expect(outsideFolders(fs.readFileSync(created.path, 'utf8'))).toBe(outsideFolders(annotated));

      const removed = service.removeFolder(created.path, docsDir);
      expect(removed.folders.map((folder) => folder.name)).toEqual(['Server', 'Client']);
      expect(outsideFolders(fs.readFileSync(created.path, 'utf8'))).toBe(outsideFolders(annotated));
      // D5: the folder is still on disk.
      expect(fs.existsSync(docsDir)).toBe(true);

      const read2 = service.read(created.path);
      expect(read2.folders.map((folder) => folder.path)).toEqual([serverDir, clientDir]);
    });

    it('keeps the comments, settings, extensions and folder order of a hand written file', () => {
      const next = service.addFolder(workspaceFile, { name: 'Extra', path: docsDir });
      const text = fs.readFileSync(workspaceFile, 'utf8');

      expect(outsideFolders(text)).toBe(outsideFolders(FIXTURE));
      expect(text).toContain('// Reactory workspace — hand edited, keep the comments.');
      expect(text).toContain('/* the client comes second on purpose */');
      expect(text).toContain('"git.autofetch": true, // keep this too');
      expect(text).toContain('"recommendations": ["eamodio.gitlens"]');
      expect(next.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', '📱 Client', '📚 Docs', 'Extra']);
    });

    it('removes a folder by the relative path the file stores as well as by its absolute path', () => {
      const byRelative = service.removeFolder(workspaceFile, './client');

      expect(byRelative.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', '📚 Docs']);
      expect(fs.existsSync(clientDir)).toBe(true);

      const byAbsolute = service.removeFolder(workspaceFile, serverDir);
      expect(byAbsolute.folders.map((folder) => folder.name)).toEqual(['📚 Docs']);
    });
  });

  /* ------------------------------------------------- acceptance criterion 2 */

  it('gives a workspace with no folders key one, and keeps it valid JSONC', () => {
    const text = `{
  // settings only, no folders yet
  "settings": { "git.autofetch": true }
}
`;
    fs.writeFileSync(workspaceFile, text, 'utf8');

    const added = service.addFolder(workspaceFile, { name: 'Server', path: serverDir });

    expect(added.folders.map((folder) => folder.path)).toEqual([serverDir]);
    const written = fs.readFileSync(workspaceFile, 'utf8');
    expect(written).toContain('// settings only, no folders yet');
    expect(written).toContain('"git.autofetch": true');
    expect(service.read(workspaceFile).folders.map((folder) => folder.name)).toEqual(['Server']);
  });

  /* ------------------------------------------------- acceptance criterion 3 */

  describe('refusal path', () => {
    it('refuses a file whose folders key is ambiguous and leaves it untouched', () => {
      const text = '{ "folders": [{ "path": "./server" }], "folders": [] }';
      fs.writeFileSync(workspaceFile, text, 'utf8');

      expect(rejection(() => service.addFolder(workspaceFile, { path: docsDir }))).toBe('WORKSPACE_INVALID');
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(text);
    });

    it('refuses a file with a folders value that is not an array and leaves it untouched', () => {
      const text = '{ "folders": "server" }';
      fs.writeFileSync(workspaceFile, text, 'utf8');

      expect(rejection(() => service.addFolder(workspaceFile, { path: docsDir }))).toBe('WORKSPACE_INVALID');
      expect(rejection(() => service.removeFolder(workspaceFile, serverDir))).toBe('WORKSPACE_INVALID');
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(text);
    });

    it('refuses a file that is not valid JSONC and leaves it untouched', () => {
      const text = '{ "folders": [ { "path": "./server" }';
      fs.writeFileSync(workspaceFile, text, 'utf8');

      expect(rejection(() => service.addFolder(workspaceFile, { path: docsDir }))).toBe('WORKSPACE_INVALID');
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(text);
    });
  });

  /* ------------------------------------------------- acceptance criterion 4 */

  it('refuses a traversal or a symlink escape in every operation', () => {
    fs.writeFileSync(path.join(outside, 'theirs.code-workspace'), '{ "folders": [] }', 'utf8');
    fs.symlinkSync(outside, path.join(home, 'escape'));
    fs.symlinkSync(path.join(outside, 'theirs.code-workspace'), path.join(home, 'link.code-workspace'));

    // read
    expect(rejection(() => service.read(path.join(outside, 'theirs.code-workspace')))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => service.read(path.join(home, 'link.code-workspace')))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => service.read('../outside/theirs.code-workspace'))).toBe('INVALID_PATH');

    // create
    expect(rejection(() => service.create({ name: 'x', path: outside }))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => service.create({ name: 'x', path: '../outside' }))).toBe('INVALID_PATH');

    // add folder
    expect(rejection(() => service.addFolder(workspaceFile, { path: '../outside' }))).toBe('INVALID_PATH');
    expect(rejection(() => service.addFolder(workspaceFile, { path: path.join(outside, 'elsewhere') }))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );
    expect(rejection(() => service.addFolder(workspaceFile, { path: path.join(home, 'escape') }))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );

    // remove folder
    expect(rejection(() => service.removeFolder(workspaceFile, '../outside'))).toBe('INVALID_PATH');

    // relabel a folder
    expect(rejection(() => service.renameFolder(workspaceFile, '../outside', 'X'))).toBe('INVALID_PATH');
    expect(rejection(() => service.renameFolder(path.join(outside, 'theirs.code-workspace'), './server', 'X'))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );
    expect(rejection(() => service.renameFolder(path.join(home, 'link.code-workspace'), './server', 'X'))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );

    // delete workspace
    expect(rejection(() => service.deleteWorkspace(path.join(outside, 'theirs.code-workspace')))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );
    expect(rejection(() => service.deleteWorkspace(path.join(home, 'link.code-workspace')))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );

    // …and none of the escape attempts changed anything.
    expect(fs.existsSync(path.join(outside, 'theirs.code-workspace'))).toBe(true);
    expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(FIXTURE);
  });

  /* ------------------------------------------------------- creating a file */

  describe('create', () => {
    it('suggests the workspace root when no path is given and adds the extension', () => {
      const created = service.create({ name: 'fresh' });

      expect(created.path).toBe(path.join(home, '.reactor', 'workspaces', 'fresh.code-workspace'));
      expect(created.folders).toEqual([]);
      expect(fs.existsSync(created.path)).toBe(true);
    });

    it('accounts for a path that already ends in .code-workspace', () => {
      const target = path.join(home, 'projects', 'team.code-workspace');
      const created = service.create({ name: 'ignored', path: target, folders: [{ path: serverDir }] });

      expect(created.path).toBe(target);
      expect(created.name).toBe('team');
      expect(created.folders.map((folder) => folder.path)).toEqual([serverDir]);
    });

    it('writes a standard workspace file: folders only, no Reactory keys (D1)', () => {
      service.create({ name: 'standard', path: home, folders: [{ name: 'Server', path: serverDir }] });

      const content = fs.readFileSync(path.join(home, 'standard.code-workspace'), 'utf8');
      expect(JSON.parse(content)).toEqual({
        folders: [{ name: 'Server', path: './server' }],
      });
    });

    it('never overwrites an existing file', () => {
      const target = path.join(home, 'taken.code-workspace');
      fs.writeFileSync(target, '{ "folders": [] }', 'utf8');

      expect(rejection(() => service.create({ name: 'taken', path: home }))).toBe('WORKSPACE_INVALID');
      expect(fs.readFileSync(target, 'utf8')).toBe('{ "folders": [] }');
    });

    it('refuses an empty name and a name with a separator', () => {
      expect(rejection(() => service.create({ name: '  ' }))).toBe('INVALID_PATH');
      expect(rejection(() => service.create({ name: 'a/b' }))).toBe('INVALID_PATH');
      expect(rejection(() => service.create({ name: 'a\\b' }))).toBe('INVALID_PATH');
    });

    it('refuses the same folder twice in one request', () => {
      expect(
        rejection(() =>
          service.create({
            name: 'dupes',
            path: home,
            folders: [{ path: serverDir }, { path: './server' }],
          }),
        ),
      ).toBe('FOLDER_DUPLICATE');
    });

    it('refuses a folder that is not a folder on disk', () => {
      expect(
        rejection(() => service.create({ name: 'missing', path: home, folders: [{ path: path.join(home, 'nope') }] })),
      ).toBe('FOLDER_MISSING');
    });
  });

  /* ---------------------------------------------------------- adding folders */

  describe('addFolder', () => {
    it('stores a folder under the workspace folder as ./name and one outside it as an absolute path', () => {
      const target = path.join(home, 'projects', 'x.code-workspace');
      fs.mkdirSync(path.join(home, 'projects', 'nested'), { recursive: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '{ "folders": [] }', 'utf8');

      service.addFolder(target, { name: 'Nested', path: path.join(home, 'projects', 'nested') });
      expect(fs.readFileSync(target, 'utf8')).toContain('"path": "./nested"');

      // `docs` is a sibling of `projects`, so it is stored as it is: a long
      // `../..` chain reads worse than the path the user picked.
      service.addFolder(target, { path: docsDir });
      expect(fs.readFileSync(target, 'utf8')).toContain(`"path": "${docsDir}"`);
    });

    it('refuses a folder the workspace already lists', () => {
      expect(rejection(() => service.addFolder(workspaceFile, { path: './server' }))).toBe('FOLDER_EXISTS');
      expect(rejection(() => service.addFolder(workspaceFile, { path: serverDir }))).toBe('FOLDER_EXISTS');
    });

    it('refuses a folder that is not on disk', () => {
      expect(rejection(() => service.addFolder(workspaceFile, { path: path.join(home, 'nope') }))).toBe('FOLDER_MISSING');
    });

    it('refuses a blank folder path', () => {
      expect(rejection(() => service.addFolder(workspaceFile, { path: '  ' }))).toBe('INVALID_PATH');
    });

    it('refuses a missing workspace', () => {
      expect(rejection(() => service.addFolder(path.join(home, 'nope.code-workspace'), { path: docsDir }))).toBe(
        'WORKSPACE_NOT_FOUND',
      );
    });

    it('leaves no temp file behind after a write', () => {
      service.addFolder(workspaceFile, { name: 'Extra', path: docsDir });

      expect(fs.readdirSync(home).filter((name) => name.includes('.tmp'))).toEqual([]);
    });
  });

  /* ------------------------------------------------------ relabelling a folder */

  describe('renameFolder', () => {
    it('changes the name of the matching entry and nothing else', () => {
      const renamed = service.renameFolder(workspaceFile, './client', '  Web Client  ');

      expect(renamed.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', 'Web Client', '📚 Docs']);
      // The path, the other entries and their order are untouched.
      expect(renamed.folders.map((folder) => folder.path)).toEqual([serverDir, clientDir, '/opt/docs']);

      const text = fs.readFileSync(workspaceFile, 'utf8');
      expect(outsideFolders(text)).toBe(outsideFolders(FIXTURE));
      expect(text).toContain('// Reactory workspace — hand edited, keep the comments.');
      expect(text).toContain('/* the client comes second on purpose */');
      expect(text).toContain('"git.autofetch": true, // keep this too');
      expect(text).toContain('"recommendations": ["eamodio.gitlens"]');
      expect(text).toContain('"name": "Web Client"');
      // It is still the second entry: a relabel does not append to the end.
      expect(service.read(workspaceFile).folders.map((folder) => folder.name)).toEqual([
        '🛠️ Server',
        'Web Client',
        '📚 Docs',
      ]);
    });

    it('accepts the absolute path as well as the path string the file stores', () => {
      const byAbsolute = service.renameFolder(workspaceFile, clientDir, 'Client App');
      expect(byAbsolute.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', 'Client App', '📚 Docs']);

      const byStored = service.renameFolder(workspaceFile, './server', 'API');
      expect(byStored.folders.map((folder) => folder.name)).toEqual(['API', 'Client App', '📚 Docs']);
      expect(fs.readFileSync(workspaceFile, 'utf8')).toContain('"path": "./server"');
    });

    it('refuses a folder the workspace does not list with FOLDER_MISSING', () => {
      expect(rejection(() => service.renameFolder(workspaceFile, './docs', 'Docs'))).toBe('FOLDER_MISSING');
      expect(rejection(() => service.renameFolder(workspaceFile, docsDir, 'Docs'))).toBe('FOLDER_MISSING');
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(FIXTURE);
    });

    it('clears the alias when the name is blank, so the view reports the basename', () => {
      const cleared = service.renameFolder(workspaceFile, './client', '   ');

      expect(cleared.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', 'client', '📚 Docs']);
      const text = fs.readFileSync(workspaceFile, 'utf8');
      expect(outsideFolders(text)).toBe(outsideFolders(FIXTURE));
      const { entries } = parseWorkspaceFile(text);
      expect(entries[1]).toEqual({ path: './client' });
      expect(entries.map((entry) => entry.path)).toEqual(['./server', './client', '/opt/docs']);
    });

    it('clears the alias when the name is null, as the nullable argument allows', () => {
      const cleared = service.renameFolder(workspaceFile, './server', null);

      expect(cleared.folders.map((folder) => folder.name)).toEqual(['server', '📱 Client', '📚 Docs']);
      expect(parseWorkspaceFile(fs.readFileSync(workspaceFile, 'utf8')).entries[0]).toEqual({
        path: './server',
      });
    });

    it('allows a name equal to the folder basename', () => {
      const same = service.renameFolder(workspaceFile, './client', 'client');

      expect(same.folders.map((folder) => folder.name)).toEqual(['🛠️ Server', 'client', '📚 Docs']);
      expect(fs.readFileSync(workspaceFile, 'utf8')).toContain('"name": "client"');
    });

    it('keeps any other key the entry carries', () => {
      fs.writeFileSync(
        workspaceFile,
        '{\n  "folders": [\n    {\n      "name": "App",\n      "path": "./server",\n      "extra": 1\n    }\n  ]\n}\n',
        'utf8',
      );

      service.renameFolder(workspaceFile, './server', 'Renamed');

      expect(parseWorkspaceFile(fs.readFileSync(workspaceFile, 'utf8')).entries[0]).toEqual({
        name: 'Renamed',
        path: './server',
        extra: 1,
      });
    });

    it('refuses a name with a separator, a control character or over 200 characters', () => {
      expect(rejection(() => service.renameFolder(workspaceFile, './client', 'a/b'))).toBe('INVALID_PATH');
      expect(rejection(() => service.renameFolder(workspaceFile, './client', 'a\\b'))).toBe('INVALID_PATH');
      expect(rejection(() => service.renameFolder(workspaceFile, './client', 'tab\there'))).toBe('INVALID_PATH');
      expect(rejection(() => service.renameFolder(workspaceFile, './client', 'nul\0byte'))).toBe('INVALID_PATH');
      expect(rejection(() => service.renameFolder(workspaceFile, './client', 'x'.repeat(201)))).toBe('INVALID_PATH');
      // A refused name leaves the file exactly as it was.
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(FIXTURE);

      // 200 characters is the longest name accepted.
      expect(service.renameFolder(workspaceFile, './client', 'x'.repeat(200)).folders[1].name).toHaveLength(200);
    });

    it('refuses a blank folder path and a path traversal', () => {
      expect(rejection(() => service.renameFolder(workspaceFile, '   ', 'Client'))).toBe('INVALID_PATH');
      expect(rejection(() => service.renameFolder(workspaceFile, '../client', 'Client'))).toBe('INVALID_PATH');
      expect(rejection(() => service.renameFolder(workspaceFile, './client/../server', 'Client'))).toBe('INVALID_PATH');
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(FIXTURE);
    });

    it('leaves no file in the folder and no temp file behind', () => {
      service.renameFolder(workspaceFile, './client', 'Client App');

      expect(fs.readdirSync(clientDir)).toEqual([]);
      expect(fs.readdirSync(home).filter((name) => name.includes('.tmp'))).toEqual([]);
    });
  });

  /* -------------------------------------------------------- removing folders */

  describe('removeFolder', () => {
    it('leaves the folder on disk (D5)', () => {
      service.removeFolder(workspaceFile, serverDir);

      expect(fs.existsSync(serverDir)).toBe(true);
      expect(fs.readdirSync(serverDir)).toEqual([]);
    });

    it('refuses a folder the workspace does not list', () => {
      expect(rejection(() => service.removeFolder(workspaceFile, docsDir))).toBe('FOLDER_MISSING');
    });

    it('refuses a blank folder path', () => {
      expect(rejection(() => service.removeFolder(workspaceFile, ' '))).toBe('INVALID_PATH');
    });

    it('removes the last folder and leaves an empty array', () => {
      const removed = service.removeFolder(workspaceFile, './server');
      const rest = service.removeFolder(workspaceFile, './client');
      const empty = service.removeFolder(workspaceFile, '/opt/docs');

      expect(removed.folders).toHaveLength(2);
      expect(rest.folders).toHaveLength(1);
      expect(empty.folders).toEqual([]);
      expect(fs.readFileSync(workspaceFile, 'utf8')).toContain('"folders": []');
    });
  });

  /* ------------------------------------------------------- deleting a workspace */

  describe('deleteWorkspace', () => {
    it('deletes the .code-workspace file and nothing else', () => {
      const result = service.deleteWorkspace(workspaceFile);

      expect(result).toEqual({
        __typename: 'ReactoryWorkspaceDeleteSuccess',
        path: workspaceFile,
        name: 'reactory',
      });
      expect(fs.existsSync(workspaceFile)).toBe(false);
      // The folders it listed are untouched.
      expect(fs.existsSync(serverDir)).toBe(true);
      expect(fs.existsSync(clientDir)).toBe(true);
      expect(fs.readdirSync(home).sort()).toEqual(['client', 'docs', 'server']);
    });

    it('refuses a file that is not a .code-workspace file', () => {
      const notAWorkspace = path.join(home, 'notes.json');
      fs.writeFileSync(notAWorkspace, '{ "folders": [] }', 'utf8');

      expect(rejection(() => service.deleteWorkspace(notAWorkspace))).toBe('WORKSPACE_INVALID');
      expect(fs.existsSync(notAWorkspace)).toBe(true);
    });

    it('refuses a .code-workspace file that is not a workspace, and keeps it', () => {
      const broken = path.join(home, 'broken.code-workspace');
      fs.writeFileSync(broken, 'release notes, not json', 'utf8');

      expect(rejection(() => service.deleteWorkspace(broken))).toBe('WORKSPACE_INVALID');
      expect(fs.existsSync(broken)).toBe(true);
    });

    it('refuses a missing workspace', () => {
      expect(rejection(() => service.deleteWorkspace(path.join(home, 'nope.code-workspace')))).toBe(
        'WORKSPACE_NOT_FOUND',
      );
    });
  });

  /* ------------------------------------------------- acceptance criterion 5 */

  describe('defaultRoot', () => {
    it('suggests ~/.reactor/workspaces on a desktop install', () => {
      const root = service.defaultRoot();

      expect(root.__typename).toBe('ReactoryWorkspaceDefaultRoot');
      expect(root.path).toBe(path.join(home, '.reactor', 'workspaces'));
      expect(root.root).toBe(root.path);
      expect(root.source).toBe('desktop-home');
      expect(root.writable).toBe(true);
    });

    it('suggests REACTOR_WORKSPACE_ROOT/<userId> when hosted, outside APP_DATA_ROOT', () => {
      delete process.env.IS_DESKTOP_INSTALL;
      process.env.REACTOR_WORKSPACE_ROOT = path.join(tmp, 'workspaces');

      const root = service.defaultRoot();
      const userId = context.user._id.toString();

      expect(root.path).toBe(path.join(tmp, 'workspaces', userId));
      expect(root.root).toBe(path.join(tmp, 'workspaces'));
      expect(root.source).toBe('reactor-workspace-root');
      expect(isUnderAppDataRoot(root.path)).toBe(false);
      expect(resolveWorkspaceRoot(userId).path.startsWith(process.env.APP_DATA_ROOT)).toBe(false);
    });

    it('refuses a workspace root that is inside APP_DATA_ROOT, which the CDN publishes', () => {
      delete process.env.IS_DESKTOP_INSTALL;
      process.env.REACTOR_WORKSPACE_ROOT = path.join(process.env.APP_DATA_ROOT, 'workspaces');

      expect(rejection(() => service.defaultRoot())).toBe('INVALID_PATH');
      expect(rejection(() => service.create({ name: 'leak' }))).toBe('INVALID_PATH');

      // …and the tree is not reachable for a workspace either.
      const leaked = path.join(process.env.APP_DATA_ROOT, 'workspaces', context.user._id.toString());
      fs.mkdirSync(leaked, { recursive: true });
      expect(rejection(() => service.read(path.join(leaked, 'x.code-workspace')))).toBe('PATH_OUTSIDE_WORKSPACE');
    });

    it('falls back to the server home and still refuses a root inside APP_DATA_ROOT', () => {
      delete process.env.IS_DESKTOP_INSTALL;
      const root = service.defaultRoot();

      expect(root.source).toBe('hosted-home');
      expect(isUnderAppDataRoot(root.path)).toBe(false);
    });

    it('reports a root as not writable when its nearest existing folder is not', () => {
      const blocked = path.join(tmp, 'blocked');
      fs.mkdirSync(blocked);
      fs.chmodSync(blocked, 0o500);
      process.env.REACTOR_HOME_PATH = blocked;
      try {
        expect(service.defaultRoot().writable).toBe(false);
      } finally {
        fs.chmodSync(blocked, 0o700);
      }
    });

    it('creates the suggested root when a workspace is created with no path', () => {
      delete process.env.IS_DESKTOP_INSTALL;
      process.env.REACTOR_WORKSPACE_ROOT = path.join(tmp, 'workspaces');

      const created = service.create({ name: 'hosted' });

      expect(created.path).toBe(path.join(tmp, 'workspaces', context.user._id.toString(), 'hosted.code-workspace'));
      expect(service.read(created.path).name).toBe('hosted');
    });
  });

  /* ------------------------------------------------- item CRUD (WP-03, D5) */

  describe('item CRUD inside a workspace folder', () => {
    it('creates a folder and a file in a listed folder, and leaves the workspace file byte-identical', () => {
      const before = fs.readFileSync(workspaceFile, 'utf8');

      // The folder by its label, then by the path string the file stores.
      const afterFolder = service.createFolder(workspaceFile, '🛠️ Server', '.', 'fresh');
      service.createFile(workspaceFile, './server', '.', 'todo.md', '# notes\n');

      expect(fs.statSync(path.join(serverDir, 'fresh')).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(serverDir, 'todo.md'), 'utf8')).toBe('# notes\n');

      expect(afterFolder.__typename).toBe('ReactoryWorkspace');
      expect(afterFolder.folders.map((folder) => folder.path)).toEqual([serverDir, clientDir, '/opt/docs']);
      // D5: editing what is inside a folder is not the workspace file's business.
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(before);
    });

    it('names the workspace folder by the absolute path the read model returns', () => {
      const folderPath = service.read(workspaceFile).folders[1].path;

      service.createFile(workspaceFile, folderPath, '.', 'client.txt', 'hi');

      expect(fs.readFileSync(path.join(clientDir, 'client.txt'), 'utf8')).toBe('hi');
    });

    it('creates into a sub-folder, named relatively or absolutely', () => {
      service.createFolder(workspaceFile, './server', '.', 'deep');
      const deepDir = path.join(serverDir, 'deep');

      service.createFile(workspaceFile, './server', 'deep', 'a.txt', 'a');
      service.createFile(workspaceFile, './server', deepDir, 'b.txt', 'b');

      expect(fs.existsSync(path.join(deepDir, 'a.txt'))).toBe(true);
      expect(fs.existsSync(path.join(deepDir, 'b.txt'))).toBe(true);
    });

    it('refuses a second create of the same name with ITEM_EXISTS', () => {
      service.createFolder(workspaceFile, './server', '.', 'fresh');
      service.createFile(workspaceFile, './server', '.', 'todo.md', 'first');

      expect(rejection(() => service.createFolder(workspaceFile, './server', '.', 'fresh'))).toBe('ITEM_EXISTS');
      expect(rejection(() => service.createFile(workspaceFile, './server', '.', 'todo.md', 'second'))).toBe('ITEM_EXISTS');
      expect(fs.readFileSync(path.join(serverDir, 'todo.md'), 'utf8')).toBe('first');
    });

    it('renames a file and a folder: the old path is gone and the new one exists', () => {
      fs.writeFileSync(path.join(serverDir, 'old.txt'), 'x', 'utf8');
      fs.mkdirSync(path.join(serverDir, 'before'));
      fs.writeFileSync(path.join(serverDir, 'before', 'inside.txt'), 'y', 'utf8');

      service.renameItem(workspaceFile, './server', 'old.txt', 'new.txt');
      service.renameItem(workspaceFile, './server', 'before', 'after');

      expect(fs.existsSync(path.join(serverDir, 'old.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(serverDir, 'new.txt'), 'utf8')).toBe('x');
      expect(fs.existsSync(path.join(serverDir, 'before'))).toBe(false);
      expect(fs.readFileSync(path.join(serverDir, 'after', 'inside.txt'), 'utf8')).toBe('y');
    });

    it('deletes a file, an empty folder, and a non-empty folder with recursive: true', () => {
      fs.writeFileSync(path.join(serverDir, 'bye.txt'), 'x', 'utf8');
      fs.mkdirSync(path.join(serverDir, 'hollow'));
      fs.mkdirSync(path.join(serverDir, 'full'));
      fs.writeFileSync(path.join(serverDir, 'full', 'kept.txt'), 'x', 'utf8');

      service.deleteItem(workspaceFile, './server', 'bye.txt');
      service.deleteItem(workspaceFile, './server', 'hollow');
      service.deleteItem(workspaceFile, './server', 'full', true);

      expect(fs.existsSync(path.join(serverDir, 'bye.txt'))).toBe(false);
      expect(fs.existsSync(path.join(serverDir, 'hollow'))).toBe(false);
      expect(fs.existsSync(path.join(serverDir, 'full'))).toBe(false);
    });

    it('refuses a non-empty folder without recursive and removes nothing', () => {
      fs.mkdirSync(path.join(serverDir, 'full'));
      fs.writeFileSync(path.join(serverDir, 'full', 'kept.txt'), 'x', 'utf8');

      expect(rejection(() => service.deleteItem(workspaceFile, './server', 'full'))).toBe('DIRECTORY_NOT_EMPTY');
      expect(rejection(() => service.deleteItem(workspaceFile, './server', 'full', false))).toBe('DIRECTORY_NOT_EMPTY');
      expect(fs.readFileSync(path.join(serverDir, 'full', 'kept.txt'), 'utf8')).toBe('x');
    });

    it('refuses a folder the workspace does not list, and one only listed below another', () => {
      fs.mkdirSync(path.join(home, 'not-listed'));
      fs.mkdirSync(path.join(serverDir, 'inner'));

      // Not inside any folder the workspace lists at all.
      expect(rejection(() => service.createFolder(workspaceFile, path.join(home, 'not-listed'), '.', 'x'))).toBe('PATH_OUTSIDE_WORKSPACE');
      // A sub-folder of a listed folder is not the workspace folder.
      expect(rejection(() => service.createFolder(workspaceFile, path.join(serverDir, 'inner'), '.', 'x'))).toBe('FOLDER_MISSING');
      // A bare relative name is resolved against the workspace file's own folder,
      // so `home/inner` — not `home/server/inner` — is what it names.
      expect(rejection(() => service.createFolder(workspaceFile, 'inner', '.', 'x'))).toBe('PATH_OUTSIDE_WORKSPACE');
    });

    it('refuses a folder the workspace lists but this caller cannot reach', () => {
      expect(rejection(() => service.createFolder(workspaceFile, '/opt/docs', '.', 'x'))).toBe('PATH_OUTSIDE_WORKSPACE');
    });

    it('refuses a path outside the workspace folder: a traversal and an absolute path', () => {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'do not touch', 'utf8');

      expect(rejection(() => service.createFile(workspaceFile, './server', '../../outside', 'x.txt'))).toBe('INVALID_PATH');
      expect(rejection(() => service.createFile(workspaceFile, './server', outside, 'x.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => service.deleteItem(workspaceFile, './server', path.join(outside, 'secret.txt')))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => service.renameItem(workspaceFile, './server', path.join(outside, 'secret.txt'), 'stolen.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');

      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('do not touch');
      expect(fs.readdirSync(outside)).toEqual(['secret.txt']);
    });

    it('refuses a symlink inside the workspace folder and leaves what it points at alone', () => {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'do not touch', 'utf8');
      fs.symlinkSync(outside, path.join(serverDir, 'escape'));

      expect(rejection(() => service.deleteItem(workspaceFile, './server', 'escape', true))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => service.createFile(workspaceFile, './server', 'escape', 'x.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => service.renameItem(workspaceFile, './server', 'escape', 'renamed'))).toBe('PATH_OUTSIDE_WORKSPACE');

      expect(fs.lstatSync(path.join(serverDir, 'escape')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('do not touch');
    });

    it('never writes through the legacy stub folder under APP_DATA_ROOT', () => {
      const legacy = path.join(
        process.env.APP_DATA_ROOT,
        'profiles',
        context.user._id.toString(),
        'files',
        context.partner._id.toString(),
        'home',
      );
      fs.mkdirSync(legacy, { recursive: true });

      // The legacy ReactoryCreateFolder path is not a root this feature accepts.
      expect(rejection(() => service.createFolder(workspaceFile, './server', legacy, 'x'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(fs.readdirSync(legacy)).toEqual([]);
    });

    it('refuses an item operation with no signed-in user', () => {
      const anon = new ReactoryWorkspaceService({} as any, { ...context, user: undefined });

      expect(rejection(() => anon.createFolder(workspaceFile, './server', '.', 'x'))).toBe('INVALID_PATH');
      expect(rejection(() => anon.createFile(workspaceFile, './server', '.', 'x.txt'))).toBe('INVALID_PATH');
      expect(rejection(() => anon.renameItem(workspaceFile, './server', 'x', 'y'))).toBe('INVALID_PATH');
      expect(rejection(() => anon.deleteItem(workspaceFile, './server', 'x'))).toBe('INVALID_PATH');
      expect(fs.readdirSync(serverDir)).toEqual([]);
    });

    it('refuses a caller who is not the owner of the workspace', () => {
      // Hosted layout: the home root is per user, so another user's workspace
      // file is not a path this caller can reach at all.
      delete process.env.IS_DESKTOP_INSTALL;
      delete process.env.REACTOR_HOME_PATH;
      delete process.env.REACTOR_WORKSPACE_ROOT;
      process.env.APP_DATA_ROOT = path.join(tmp, 'app-data');

      const ownerHome = path.join(
        process.env.APP_DATA_ROOT,
        'profiles',
        context.user._id.toString(),
        'files',
        context.partner._id.toString(),
        'home',
      );
      const ownerFolder = path.join(ownerHome, 'server');
      fs.mkdirSync(ownerFolder, { recursive: true });
      const ownedWorkspace = path.join(ownerHome, 'owned.code-workspace');
      fs.writeFileSync(ownedWorkspace, JSON.stringify({ folders: [{ path: './server' }] }), 'utf8');

      const owner = new ReactoryWorkspaceService({} as any, context);
      owner.createFile(ownedWorkspace, './server', '.', 'mine.txt', 'mine');
      expect(fs.readFileSync(path.join(ownerFolder, 'mine.txt'), 'utf8')).toBe('mine');

      const stranger = new ReactoryWorkspaceService({} as any, makeContext());
      expect(rejection(() => stranger.createFolder(ownedWorkspace, './server', '.', 'hack'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => stranger.createFile(ownedWorkspace, ownerFolder, '.', 'hack.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => stranger.renameItem(ownedWorkspace, './server', 'mine.txt', 'theirs.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => stranger.deleteItem(ownedWorkspace, './server', 'mine.txt', true))).toBe('PATH_OUTSIDE_WORKSPACE');
      // A relabel is refused for a workspace this caller may not reach either.
      expect(rejection(() => stranger.renameFolder(ownedWorkspace, './server', 'Hack'))).toBe(
        'PATH_OUTSIDE_WORKSPACE',
      );

      expect(fs.readFileSync(path.join(ownerFolder, 'mine.txt'), 'utf8')).toBe('mine');
    });
  });
});
