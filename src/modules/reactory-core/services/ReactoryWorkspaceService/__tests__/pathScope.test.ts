import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../workspaceFile';
import {
  canonicaliseExistingPrefix,
  hasTraversal,
  isInsideOrEqual,
  resolveScopedPath,
} from '../pathScope';

const rejection = (run: () => unknown): string => {
  try {
    run();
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

describe('pathScope — resolveScopedPath', () => {
  let tmp: string;
  let home: string;
  let outside: string;

  beforeEach(() => {
    // `realpath` because a macOS temp dir lives behind the /var -> /private/var
    // symlink: the canonical root is what a resolved path must compare equal to.
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsscope-')));
    home = path.join(tmp, 'home');
    outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(home, 'project'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    removeTree(tmp);
  });

  it('resolves a path inside a root and returns it canonical', () => {
    const resolved = resolveScopedPath(path.join(home, 'project'), { roots: [home] });

    expect(resolved).toBe(path.join(home, 'project'));
  });

  it('resolves a relative path against the base folder', () => {
    const resolved = resolveScopedPath('project/notes.code-workspace', { roots: [home], baseDir: home });

    expect(resolved).toBe(path.join(home, 'project', 'notes.code-workspace'));
  });

  it('allows the root itself', () => {
    expect(resolveScopedPath(home, { roots: [home] })).toBe(home);
  });

  it('allows a path that does not exist yet, so a workspace file can be created', () => {
    const target = path.join(home, 'not', 'yet', 'new.code-workspace');

    expect(resolveScopedPath(target, { roots: [home] })).toBe(target);
  });

  it("refuses a '..' segment before resolving it", () => {
    expect(rejection(() => resolveScopedPath('../outside', { roots: [home], baseDir: home }))).toBe('INVALID_PATH');
    // `path.join` normalises the segment away, so the raw spelling is what
    // makes the traversal visible — and a normalised path outside the root is
    // refused as PATH_OUTSIDE_WORKSPACE, not as a traversal.
    expect(rejection(() => resolveScopedPath(`${home}/../outside`, { roots: [home] }))).toBe('INVALID_PATH');
    expect(rejection(() => resolveScopedPath(path.join(home, '..', 'outside'), { roots: [home] }))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => resolveScopedPath('project/../../outside', { roots: [home], baseDir: home }))).toBe('INVALID_PATH');
  });

  it('refuses a blank path and a null byte', () => {
    expect(rejection(() => resolveScopedPath('   ', { roots: [home] }))).toBe('INVALID_PATH');
    expect(rejection(() => resolveScopedPath('project\0x', { roots: [home], baseDir: home }))).toBe('INVALID_PATH');
  });

  it('refuses a path outside every root', () => {
    expect(rejection(() => resolveScopedPath(outside, { roots: [home] }))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => resolveScopedPath('/etc/passwd', { roots: [home] }))).toBe('PATH_OUTSIDE_WORKSPACE');
  });

  it('refuses a sibling folder whose name merely starts with the root name', () => {
    const sibling = `${home}-other`;
    fs.mkdirSync(sibling, { recursive: true });

    expect(rejection(() => resolveScopedPath(sibling, { roots: [home] }))).toBe('PATH_OUTSIDE_WORKSPACE');
  });

  it('refuses a symlink inside the root that points outside it', () => {
    const link = path.join(home, 'escape');
    fs.symlinkSync(outside, link);

    expect(rejection(() => resolveScopedPath(link, { roots: [home] }))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => resolveScopedPath(path.join(home, 'escape', 'new.code-workspace'), { roots: [home] }))).toBe(
      'PATH_OUTSIDE_WORKSPACE',
    );
  });

  it('matches a root that is itself reached through a symlink', () => {
    const linkToHome = path.join(tmp, 'home-link');
    fs.symlinkSync(home, linkToHome);

    // A path spelled through the link is inside the (canonical) root.
    expect(resolveScopedPath(path.join(linkToHome, 'project'), { roots: [home] })).toBe(path.join(home, 'project'));
    // And a root spelled through the link matches a canonical path.
    expect(resolveScopedPath(path.join(home, 'project'), { roots: [linkToHome] })).toBe(path.join(home, 'project'));
  });

  it('allows a path in the second root as well as the first', () => {
    const workspaceRoot = path.join(tmp, 'workspaces', 'user-1');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    expect(resolveScopedPath(path.join(workspaceRoot, 'a.code-workspace'), { roots: [home, workspaceRoot] })).toBe(
      path.join(workspaceRoot, 'a.code-workspace'),
    );
  });

  it('refuses everything when there is no root to check against', () => {
    expect(rejection(() => resolveScopedPath(home, { roots: [] }))).toBe('PATH_OUTSIDE_WORKSPACE');
    expect(rejection(() => resolveScopedPath(home, { roots: [''] }))).toBe('PATH_OUTSIDE_WORKSPACE');
  });
});

describe('pathScope — helpers', () => {
  it('canonicalises the longest existing prefix and keeps the rest', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsPrefix-')));
    try {
      fs.mkdirSync(path.join(tmp, 'a'));
      const spelled = path.join(tmp, 'a', 'b', 'c');

      expect(canonicaliseExistingPrefix(spelled)).toBe(path.join(tmp, 'a', 'b', 'c'));
      expect(canonicaliseExistingPrefix(path.join(tmp, 'a'))).toBe(fs.realpathSync(path.join(tmp, 'a')));
    } finally {
      removeTree(tmp);
    }
  });

  it('spots a traversal segment however it is spelled', () => {
    expect(hasTraversal('..')).toBe(true);
    expect(hasTraversal('./../x')).toBe(true);
    expect(hasTraversal('a\\..\\b')).toBe(true);
    expect(hasTraversal('a..b')).toBe(false);
    expect(hasTraversal('./a/b')).toBe(false);
  });

  it('treats a folder as inside itself and refuses a sibling prefix', () => {
    expect(isInsideOrEqual('/a/b', '/a/b')).toBe(true);
    expect(isInsideOrEqual('/a/b/c', '/a/b')).toBe(true);
    expect(isInsideOrEqual('/a/bc', '/a/b')).toBe(false);
    expect(isInsideOrEqual('/a', '/a/b')).toBe(false);
  });
});
