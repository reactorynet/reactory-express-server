import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  WorkspaceError,
  deriveWorkspaceName,
  duplicateFolderPaths,
  findFolderIndex,
  parseJsonc,
  parseWorkspaceFile,
  relativeFolderPath,
  renderWorkspaceFile,
  resolveFolderPath,
  scanWorkspace,
  toWorkspaceFolderPath,
  updateWorkspaceFolders,
  verifyWorkspaceEdit,
  writeWorkspaceFile,
} from '../workspaceFile';
import type { IWorkspaceFolderEntry } from '../workspaceFile';

/**
 * A workspace in the shape the repo's own `reactory-*.code-workspace` files use
 * (folders + settings + extensions), with the things a serializer round trip
 * would destroy: a `//` header, a `/* *​/` comment between two folders, a
 * trailing comma, a 2-space indent and a deliberately non-alphabetical order.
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

/** Everything outside the `folders` array value, as one string to compare. */
const outsideFolders = (text: string): string => {
  const span = scanWorkspace(text).folders;
  if (!span) throw new Error('the fixture has no folders array');
  return `${text.slice(0, span.start)}⁞${text.slice(span.end)}`;
};

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return err instanceof WorkspaceError ? err.code : `unexpected:${String(err)}`;
  }
  return 'no-error';
};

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

describe('workspaceFile — parsing', () => {
  it('parses JSONC: line and block comments, trailing commas and a BOM', () => {
    const parsed = parseJsonc(`\uFEFF{\n  // a comment\n  "a": 1, /* inline */\n  "b": [1, 2,],\n}`) as Record<string, unknown>;

    expect(parsed).toEqual({ a: 1, b: [1, 2] });
  });

  it('does not mistake a comment marker inside a string for a comment', () => {
    const parsed = parseJsonc('{ "url": "https://x.test/a//b", "note": "/* not a comment */" }') as Record<string, unknown>;

    expect(parsed).toEqual({ url: 'https://x.test/a//b', note: '/* not a comment */' });
  });

  it('refuses text that is not valid JSONC with WORKSPACE_INVALID', () => {
    expect(code(() => parseJsonc('{ "a": }'))).toBe('WORKSPACE_INVALID');
    expect(code(() => parseJsonc('{ "a": 1 /* unterminated'))).toBe('WORKSPACE_INVALID');
  });

  it('refuses a document whose top level is not an object', () => {
    expect(code(() => parseWorkspaceFile('[1, 2]'))).toBe('WORKSPACE_INVALID');
  });

  it('refuses a "folders" value that is not an array', () => {
    expect(code(() => parseWorkspaceFile('{ "folders": "server" }'))).toBe('WORKSPACE_INVALID');
  });

  it('reads the entries in file order and keeps unknown entry keys', () => {
    const { entries } = parseWorkspaceFile(FIXTURE);

    expect(entries.map((entry) => entry.path)).toEqual(['./server', './client', '/opt/docs']);
    expect(entries.map((entry) => entry.name)).toEqual(['🛠️ Server', '📱 Client', '📚 Docs']);
  });

  it('keeps a key it does not know about on a folder entry', () => {
    const { entries } = parseWorkspaceFile('{ "folders": [{ "path": "./a", "color": "red" }] }');

    expect(entries[0]).toEqual({ path: './a', color: 'red' });
  });

  it('skips an entry with no string path, as the file explorer always has', () => {
    const { entries } = parseWorkspaceFile('{ "folders": [{ "name": "no path" }, "./bare", { "path": "./a" }] }');

    expect(entries).toEqual([{ path: './a' }]);
  });

  it('returns no entries for a file without a folders key', () => {
    const { entries, data } = parseWorkspaceFile('{ "settings": {} }');

    expect(entries).toEqual([]);
    expect(data.settings).toEqual({});
  });
});

describe('workspaceFile — locating the folders array', () => {
  it('locates the array and nothing else in a commented document', () => {
    const text = `{
  // "folders": [ this one is inside a comment ]
  "settings": { "folders": "[not the array]" },
  "folders": [
    { "path": "./a" }
  ]
}`;
    const span = scanWorkspace(text).folders!;

    expect(text.slice(span.start, span.end)).toBe('[\n    { "path": "./a" }\n  ]');
    expect(span.keyIndent).toBe('  ');
    expect(span.inline).toBe(false);
  });

  it('reports no folders span for a file without the key', () => {
    expect(scanWorkspace('{ "settings": {} }').folders).toBeNull();
  });

  it('refuses a document with two folders keys', () => {
    expect(code(() => scanWorkspace('{ "folders": [], "folders": [] }'))).toBe('WORKSPACE_INVALID');
  });

  it('refuses a folders value that is not an array', () => {
    expect(code(() => scanWorkspace('{ "folders": {} }'))).toBe('WORKSPACE_INVALID');
  });

  it('refuses a document that is not a workspace object at all', () => {
    expect(code(() => scanWorkspace('not json'))).toBe('WORKSPACE_INVALID');
    expect(code(() => scanWorkspace('{ "folders": [ '))).toBe('WORKSPACE_INVALID');
  });

  it('notes a key that shares its line with the opening brace', () => {
    const span = scanWorkspace('{ "folders": [{ "path": "./a" }] }').folders!;

    expect(span.inline).toBe(true);
  });
});

describe('workspaceFile — surgical write', () => {
  it('leaves every byte outside the folders array identical', () => {
    const { entries } = parseWorkspaceFile(FIXTURE);
    const next = updateWorkspaceFolders(FIXTURE, [...entries, { name: 'Extra', path: './extra' }]);

    expect(outsideFolders(next)).toBe(outsideFolders(FIXTURE));
  });

  it('keeps the comments, settings, extensions and folder order through an edit', () => {
    const { entries } = parseWorkspaceFile(FIXTURE);
    const next = updateWorkspaceFolders(FIXTURE, entries.filter((entry) => entry.path !== './client'));

    expect(next).toContain('// Reactory workspace — hand edited, keep the comments.');
    expect(next).toContain('/* the client comes second on purpose */');
    expect(next).toContain('"git.autofetch": true, // keep this too');
    expect(next).toContain('"recommendations": ["eamodio.gitlens"]');

    const reparsed = parseWorkspaceFile(next).entries;
    expect(reparsed.map((entry) => entry.path)).toEqual(['./server', '/opt/docs']);
  });

  it('drops a comment that sits inside the folders array, which is the replaced range', () => {
    // D3 preserves everything *outside* the array; a comment between two entries
    // is inside the range being replaced, so it goes with the entries.
    const text = '{\n  "folders": [\n    // inner note\n    { "path": "./a" }\n  ]\n}';
    const next = updateWorkspaceFolders(text, [{ path: './a' }, { path: './b' }]);

    expect(next).not.toContain('inner note');
    expect(parseWorkspaceFile(next).entries).toEqual([{ path: './a' }, { path: './b' }]);
  });

  it('keeps a CRLF document CRLF', () => {
    const crlf = FIXTURE.split('\n').join('\r\n');
    const { entries } = parseWorkspaceFile(crlf);
    const next = updateWorkspaceFolders(crlf, entries);

    expect(next.includes('\r\n')).toBe(true);
    expect(next.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('keeps a one-space-per-level file indented the way it already was', () => {
    const text = '{\n "folders": [\n  {\n   "path": "./a"\n  }\n ]\n}';
    const next = updateWorkspaceFolders(text, [{ name: 'B', path: './b' }]);

    expect(next).toBe('{\n "folders": [\n  {\n   "name": "B",\n   "path": "./b"\n  }\n ]\n}');
  });

  it('gives a file without a folders key one, keeping its comments', () => {
    const text = `{
  // only settings here
  "settings": { "git.autofetch": true }
}
`;
    const next = updateWorkspaceFolders(text, [{ name: 'A', path: './a' }]);

    expect(next).toContain('// only settings here');
    expect(next).toContain('"git.autofetch": true');
    expect(parseWorkspaceFile(next).entries).toEqual([{ name: 'A', path: './a' }]);
    expect(code(() => parseJsonc(next))).toBe('no-error');
  });

  it('gives an empty object a folders key', () => {
    const next = updateWorkspaceFolders('{}', [{ path: './a' }]);

    expect(parseWorkspaceFile(next).entries).toEqual([{ path: './a' }]);
  });

  it('writes the folders key into a document whose last member had a trailing comma', () => {
    const text = '{\n  "settings": {},\n}\n';
    const next = updateWorkspaceFolders(text, [{ path: './a' }]);

    expect(next).toContain('"settings": {},');
    expect(parseWorkspaceFile(next).entries).toEqual([{ path: './a' }]);
  });

  it('refuses a file whose folders array cannot be located and returns nothing to write', () => {
    expect(code(() => updateWorkspaceFolders('{ "folders": [], "folders": [] }', []))).toBe('WORKSPACE_INVALID');
  });

  it('refuses to accept an edit that does not re-parse to the expected content', () => {
    // The guard `updateWorkspaceFolders` runs before anything is written.
    expect(code(() => verifyWorkspaceEdit('{ "folders": [] }', { folders: [{ path: './a' }] }))).toBe('WORKSPACE_INVALID');
  });

  it('accepts an edit that does re-parse to the expected content, whatever the key order', () => {
    expect(code(() => verifyWorkspaceEdit('{ "folders": [{ "path": "./a" }] }', { folders: [{ path: './a' }] }))).toBe('no-error');
  });

  it('writes an empty folders array as []', () => {
    const { entries } = parseWorkspaceFile(FIXTURE);
    const next = updateWorkspaceFolders(FIXTURE, []);

    expect(next).toContain('"folders": []');
    expect(entries).toHaveLength(3);
    expect(outsideFolders(next)).toBe(outsideFolders(FIXTURE));
  });
});

describe('workspaceFile — path helpers', () => {
  it('resolves a relative folder against the workspace file folder and leaves an absolute one alone', () => {
    expect(resolveFolderPath('/work/ws', './server')).toBe('/work/ws/server');
    expect(resolveFolderPath('/work/ws', 'server')).toBe('/work/ws/server');
    expect(resolveFolderPath('/work/ws', '/opt/docs')).toBe('/opt/docs');
  });

  it('reports the path of a folder relative to the workspace file folder', () => {
    expect(relativeFolderPath('/work/ws', '/work/ws/server')).toBe('server');
    expect(relativeFolderPath('/work/ws', '/work/other')).toBe('../other');
    expect(relativeFolderPath('/work/ws', '/work/ws')).toBe('.');
  });

  it('stores a folder inside the workspace folder as ./x and one outside as an absolute path', () => {
    expect(toWorkspaceFolderPath('/work/ws', '/work/ws/server')).toBe('./server');
    expect(toWorkspaceFolderPath('/work/ws', '/work/ws/nested/deep')).toBe('./nested/deep');
    expect(toWorkspaceFolderPath('/work/ws', '/opt/docs')).toBe('/opt/docs');
    expect(toWorkspaceFolderPath('/work/ws', '/work/ws')).toBe('.');
  });

  it('derives the workspace name from the file name', () => {
    expect(deriveWorkspaceName('/work/reactory-all.code-workspace')).toBe('reactory-all');
    expect(deriveWorkspaceName('/work/My.Code-Workspace')).toBe('My');
    expect(deriveWorkspaceName('/work/.code-workspace')).toBe('.code-workspace');
  });

  it('finds a folder listed twice under two spellings of the same path', () => {
    const entries: IWorkspaceFolderEntry[] = [
      { path: './server' },
      { path: 'server' },
      { path: '/opt/docs' },
    ];

    expect(duplicateFolderPaths(entries, '/work/ws')).toEqual(['/work/ws/server']);
  });

  it('finds an entry by its resolved path or by the string the file stores', () => {
    const entries: IWorkspaceFolderEntry[] = [{ path: './server' }, { path: '/opt/docs' }];

    expect(findFolderIndex(entries, '/work/ws', '/work/ws/server')).toBe(0);
    expect(findFolderIndex(entries, '/work/ws', './server')).toBe(0);
    expect(findFolderIndex(entries, '/work/ws', '/opt/docs')).toBe(1);
    expect(findFolderIndex(entries, '/work/ws', '/work/ws/missing')).toBe(-1);
  });
});

describe('workspaceFile — creating and writing', () => {
  it('renders a new workspace file with folders only', () => {
    const content = renderWorkspaceFile([{ name: 'Server', path: './server' }]);

    expect(content).toBe(
      ['{', '  "folders": [', '    {', '      "name": "Server",', '      "path": "./server"', '    }', '  ]', '}', ''].join('\n'),
    );
    expect(parseWorkspaceFile(content).entries).toEqual([{ name: 'Server', path: './server' }]);
  });

  it('renders an empty folders array for a workspace with no folders', () => {
    expect(renderWorkspaceFile([])).toBe('{\n  "folders": []\n}\n');
  });

  it('writes through a temp file, keeps the mode and leaves no temp file behind', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsfile-'));
    const file = path.join(dir, 'test.code-workspace');
    try {
      fs.writeFileSync(file, '{ "folders": [] }', { mode: 0o600 });
      writeWorkspaceFile(file, '{ "folders": [{ "path": "./a" }] }');

      expect(fs.readFileSync(file, 'utf8')).toBe('{ "folders": [{ "path": "./a" }] }');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(dir)).toEqual(['test.code-workspace']);
    } finally {
      removeTree(dir);
    }
  });
});
