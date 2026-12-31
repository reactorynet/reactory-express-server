import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../workspaceFile';
import {
  createFile,
  createFolder,
  deleteItem,
  renameItem,
  resolveItemTarget,
  validateItemName,
} from '../workspaceItem';

/**
 * Item CRUD inside a workspace folder (WP-03, decision D5).
 *
 * The module is handed an already-resolved folder root, so these tests do the
 * same: one temp folder standing in for a workspace folder, one outside it, and
 * the symlinks it takes to prove the confinement.
 */

const rejection = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    return err instanceof WorkspaceError ? err.code : `unexpected:${String(err)}`;
  }
  return 'no-error';
};

/** Removes a fixture tree depth-first (fs.rmSync post-dates @types/node here). */
const removeTree = (directory: string): void => {
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(directory);
};

describe('workspaceItem', () => {
  let tmp: string;
  let folder: string;
  let outside: string;
  let sub: string;
  let empty: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-item-')));
    folder = path.join(tmp, 'folder');
    outside = path.join(tmp, 'outside');
    sub = path.join(folder, 'sub');
    empty = path.join(folder, 'empty');
    [folder, outside, sub, empty].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'hello', 'utf8');
    fs.writeFileSync(path.join(sub, 'deep.txt'), 'deep', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'do not touch', 'utf8');
  });

  afterEach(() => {
    removeTree(tmp);
  });

  /* ---------------------------------------------------------------- names */

  describe('validateItemName', () => {
    it('accepts a plain leaf name, with spaces inside it', () => {
      expect(validateItemName('notes.txt')).toBe('notes.txt');
      expect(validateItemName('My Folder')).toBe('My Folder');
      expect(validateItemName('.gitignore')).toBe('.gitignore');
    });

    it('refuses an empty name, a blank one, and one that carries whitespace', () => {
      ['', '   ', ' lead', 'trail ', ' pad '].forEach((name) => {
        expect(rejection(() => validateItemName(name))).toBe('INVALID_NAME');
      });
    });

    it('refuses a name with a path separator, or . / .., or a null byte', () => {
      ['a/b', 'a\\b', '.', '..', 'a\0b'].forEach((name) => {
        expect(rejection(() => validateItemName(name))).toBe('INVALID_NAME');
      });
    });
  });

  /* ---------------------------------------------------------------- paths */

  describe('resolveItemTarget', () => {
    it('treats a blank path and "." as the folder itself', () => {
      expect(resolveItemTarget(folder, '').path).toBe(folder);
      expect(resolveItemTarget(folder, '.').path).toBe(folder);
      expect(resolveItemTarget(folder, './').path).toBe(folder);
    });

    it('resolves a relative path against the folder, and an absolute one as given', () => {
      expect(resolveItemTarget(folder, 'sub').path).toBe(sub);
      expect(resolveItemTarget(folder, 'notes.txt').path).toBe(path.join(folder, 'notes.txt'));
      expect(resolveItemTarget(folder, sub).path).toBe(sub);
    });

    it('reports what is there, and what is not', () => {
      expect(resolveItemTarget(folder, 'notes.txt').exists).toBe(true);
      expect(resolveItemTarget(folder, 'nothing-here').exists).toBe(false);
      expect(resolveItemTarget(folder, 'nothing-here').stats).toBeNull();
    });

    it('refuses a ".." segment before resolving it, and a null byte', () => {
      expect(rejection(() => resolveItemTarget(folder, '..'))).toBe('INVALID_PATH');
      expect(rejection(() => resolveItemTarget(folder, '../outside'))).toBe('INVALID_PATH');
      expect(rejection(() => resolveItemTarget(folder, 'sub/../../outside/secret.txt'))).toBe(
        'INVALID_PATH',
      );
      expect(rejection(() => resolveItemTarget(folder, 'notes\0.txt'))).toBe('INVALID_PATH');
    });

    it('refuses an absolute path outside the folder, whether or not it exists', () => {
      expect(rejection(() => resolveItemTarget(folder, path.join(outside, 'secret.txt')))).toBe(
        'PATH_OUTSIDE_WORKSPACE',
      );
      expect(rejection(() => resolveItemTarget(folder, '/etc/passwd'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => resolveItemTarget(folder, 'no/such/thing'))).toBe('no-error');
    });

    it('resolves a path spelled through a symlink above the folder', () => {
      // What a caller reads out of the workspace file: /var/... for /private/var/...
      const spelled = path.join(tmp, 'alias');
      fs.symlinkSync(folder, spelled);
      expect(resolveItemTarget(folder, path.join(spelled, 'sub')).path).toBe(sub);
      expect(resolveItemTarget(folder, path.join(spelled, 'sub', 'deep.txt')).path).toBe(
        path.join(sub, 'deep.txt'),
      );
    });

    it('refuses a symlink inside the folder that points outside it', () => {
      fs.symlinkSync(outside, path.join(folder, 'escape'));
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(folder, 'escape.txt'));

      expect(rejection(() => resolveItemTarget(folder, 'escape'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => resolveItemTarget(folder, 'escape/secret.txt'))).toBe(
        'PATH_OUTSIDE_WORKSPACE',
      );
      expect(rejection(() => resolveItemTarget(folder, 'escape.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');
    });

    it('refuses a symlink inside the folder that points inside it too', () => {
      // Resolving this one would act on `sub` while the user clicked the link.
      fs.symlinkSync(sub, path.join(folder, 'to-sub'));

      expect(rejection(() => resolveItemTarget(folder, 'to-sub'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(rejection(() => resolveItemTarget(folder, 'to-sub/deep.txt'))).toBe(
        'PATH_OUTSIDE_WORKSPACE',
      );
    });
  });

  /* --------------------------------------------------------------- create */

  describe('createFolder', () => {
    it('creates the folder on disk and returns its path', () => {
      const created = createFolder(folder, '.', 'fresh');

      expect(created).toBe(path.join(folder, 'fresh'));
      expect(fs.statSync(created).isDirectory()).toBe(true);
    });

    it('creates inside a sub-folder', () => {
      expect(createFolder(folder, 'sub', 'nested')).toBe(path.join(sub, 'nested'));
      expect(fs.existsSync(path.join(sub, 'nested'))).toBe(true);
    });

    it('refuses a second folder of the same name', () => {
      createFolder(folder, '.', 'fresh');
      expect(rejection(() => createFolder(folder, '.', 'fresh'))).toBe('ITEM_EXISTS');
    });

    it('refuses a name that is already taken by a file', () => {
      expect(rejection(() => createFolder(folder, '.', 'notes.txt'))).toBe('ITEM_EXISTS');
    });

    it('refuses a folder to create in that is not there, or is a file', () => {
      expect(rejection(() => createFolder(folder, 'nowhere', 'x'))).toBe('ITEM_NOT_FOUND');
      expect(rejection(() => createFolder(folder, 'notes.txt', 'x'))).toBe('INVALID_PATH');
    });

    it('refuses a bad name and a path outside the folder', () => {
      expect(rejection(() => createFolder(folder, '.', 'a/b'))).toBe('INVALID_NAME');
      expect(rejection(() => createFolder(folder, outside, 'x'))).toBe('PATH_OUTSIDE_WORKSPACE');
    });
  });

  describe('createFile', () => {
    it('creates the file with the content it is given', () => {
      const created = createFile(folder, '.', 'todo.md', '# notes\n');

      expect(created).toBe(path.join(folder, 'todo.md'));
      expect(fs.readFileSync(created, 'utf8')).toBe('# notes\n');
    });

    it('creates an empty file when no content is given', () => {
      const created = createFile(folder, 'sub', 'blank.txt');

      expect(fs.readFileSync(created, 'utf8')).toBe('');
    });

    it('refuses a second file of the same name, leaving the first alone', () => {
      createFile(folder, '.', 'todo.md', 'first');

      expect(rejection(() => createFile(folder, '.', 'todo.md', 'second'))).toBe('ITEM_EXISTS');
      expect(fs.readFileSync(path.join(folder, 'todo.md'), 'utf8')).toBe('first');
    });

    it('refuses a folder to create in that is not there, or is a file', () => {
      expect(rejection(() => createFile(folder, 'nowhere', 'x.txt'))).toBe('ITEM_NOT_FOUND');
      expect(rejection(() => createFile(folder, 'notes.txt', 'x.txt'))).toBe('INVALID_PATH');
    });

    it('refuses a bad name and a path outside the folder', () => {
      expect(rejection(() => createFile(folder, '.', '..'))).toBe('INVALID_NAME');
      expect(rejection(() => createFile(folder, outside, 'x.txt'))).toBe('PATH_OUTSIDE_WORKSPACE');
    });
  });

  /* --------------------------------------------------------------- rename */

  describe('renameItem', () => {
    it('renames a file: the old path is gone and the new one exists', () => {
      const renamed = renameItem(folder, 'notes.txt', 'readme.txt');

      expect(renamed).toBe(path.join(folder, 'readme.txt'));
      expect(fs.existsSync(path.join(folder, 'notes.txt'))).toBe(false);
      expect(fs.readFileSync(renamed, 'utf8')).toBe('hello');
    });

    it('renames a folder with everything in it', () => {
      const renamed = renameItem(folder, 'sub', 'nested');

      expect(renamed).toBe(path.join(folder, 'nested'));
      expect(fs.existsSync(sub)).toBe(false);
      expect(fs.readFileSync(path.join(renamed, 'deep.txt'), 'utf8')).toBe('deep');
    });

    it('renames an item named by its absolute path', () => {
      expect(renameItem(folder, path.join(sub, 'deep.txt'), 'deeper.txt')).toBe(
        path.join(sub, 'deeper.txt'),
      );
    });

    it('refuses a name that is already taken', () => {
      expect(rejection(() => renameItem(folder, 'notes.txt', 'sub'))).toBe('ITEM_EXISTS');
      expect(fs.existsSync(path.join(folder, 'notes.txt'))).toBe(true);
    });

    it('refuses an item that is not there, and a bad name', () => {
      expect(rejection(() => renameItem(folder, 'nothing.txt', 'x.txt'))).toBe('ITEM_NOT_FOUND');
      expect(rejection(() => renameItem(folder, 'notes.txt', 'a/b'))).toBe('INVALID_NAME');
    });

    it('leaves the item where it is when the name does not change', () => {
      expect(renameItem(folder, 'notes.txt', 'notes.txt')).toBe(path.join(folder, 'notes.txt'));
      expect(fs.readFileSync(path.join(folder, 'notes.txt'), 'utf8')).toBe('hello');
    });

    it('refuses to rename the workspace folder itself', () => {
      expect(rejection(() => renameItem(folder, '.', 'renamed'))).toBe('INVALID_PATH');
      expect(fs.existsSync(folder)).toBe(true);
    });

    it('refuses to rename a symlink, leaving the link and its target alone', () => {
      const link = path.join(folder, 'to-sub');
      fs.symlinkSync(sub, link);

      expect(rejection(() => renameItem(folder, 'to-sub', 'moved'))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(sub)).toBe(true);
    });
  });

  /* --------------------------------------------------------------- delete */

  describe('deleteItem', () => {
    it('deletes a file', () => {
      expect(deleteItem(folder, 'notes.txt')).toBe(path.join(folder, 'notes.txt'));
      expect(fs.existsSync(path.join(folder, 'notes.txt'))).toBe(false);
    });

    it('deletes an empty folder', () => {
      expect(deleteItem(folder, 'empty')).toBe(empty);
      expect(fs.existsSync(empty)).toBe(false);
    });

    it('refuses a non-empty folder without recursive, and removes nothing', () => {
      expect(rejection(() => deleteItem(folder, 'sub'))).toBe('DIRECTORY_NOT_EMPTY');
      expect(fs.existsSync(sub)).toBe(true);
      expect(fs.existsSync(path.join(sub, 'deep.txt'))).toBe(true);
    });

    it('deletes a non-empty folder with recursive: true', () => {
      expect(deleteItem(folder, 'sub', true)).toBe(sub);
      expect(fs.existsSync(sub)).toBe(false);
    });

    it('deletes a tree with recursive: true, unlinking a symlink rather than following it', () => {
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(sub, 'link.txt'));

      deleteItem(folder, 'sub', true);

      expect(fs.existsSync(sub)).toBe(false);
      // The link went with the folder; what it pointed at did not.
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('do not touch');
    });

    it('refuses an item that is not there', () => {
      expect(rejection(() => deleteItem(folder, 'nothing'))).toBe('ITEM_NOT_FOUND');
    });

    it('refuses to delete the workspace folder itself, whatever `recursive` says', () => {
      expect(rejection(() => deleteItem(folder, '.', true))).toBe('INVALID_PATH');
      expect(fs.existsSync(folder)).toBe(true);
      expect(fs.existsSync(path.join(folder, 'notes.txt'))).toBe(true);
    });

    it('refuses to delete a symlink, leaving the link and its target alone', () => {
      const link = path.join(folder, 'to-outside');
      fs.symlinkSync(outside, link);

      expect(rejection(() => deleteItem(folder, 'to-outside', true))).toBe('PATH_OUTSIDE_WORKSPACE');
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('do not touch');
    });
  });
});
