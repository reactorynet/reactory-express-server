import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import { roles } from '@reactory/server-core/authentication/decorators';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';

/**
 * File access guards on ReactoryFileService — REACTORY-302016408/20261229/573637014.
 *
 * The owner test used to be a `@roles` template over `arguments[0].owner._id`.
 * The decorator evaluates a template against the wrapper's own `arguments`,
 * where `arguments[0]` is the id STRING, so the expression threw and the
 * decorator swallowed it: only ADMIN (and DEVELOPER on deleteFile) got through.
 *
 * These tests run against the REAL `@roles` decorator — it is never mocked, so
 * a refusal here is the decorator refusing and an admission is the decorator
 * letting the call reach the method body.
 */

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    log: jest.fn(),
  },
}));

const mockFindOne = jest.fn();

jest.mock('@reactory/server-modules/reactory-core/models/CoreFile', () => ({
  __esModule: true,
  default: {
    findOne: (...args: any[]) => mockFindOne(...args),
  },
}));

const FILE_ID = '507f1f77bcf86cd799439011';
const OWNER_ID = '507f1f77bcf86cd799439012';
const OTHER_ID = '507f1f77bcf86cd799439013';

const makeCtx = (rolesHeld: string[], userId: string | ObjectId = OWNER_ID): any => ({
  user: { _id: userId },
  partner: { _id: new ObjectId(), key: 'reactory' },
  hasRole: (role: string) => rolesHeld.includes(role),
  log: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

/** A file document as the service sees it: the shape CoreFile stores. */
const makeFile = (overrides: Record<string, any> = {}): any => ({
  _id: FILE_ID,
  filename: 'lesson.pdf',
  path: 'files',
  owner: undefined,
  uploadedBy: undefined,
  public: false,
  published: false,
  save: jest.fn().mockResolvedValue(undefined),
  ...overrides,
});

const stubFindOneWith = (doc: any) => {
  mockFindOne.mockReturnValue({ exec: () => Promise.resolve(doc) });
};

/**
 * Removes a temp tree depth-first. `fs.rmSync` post-dates this repository's
 * `@types/node` (10.x), so a recursive call would add an entry to the
 * typecheck baseline for a test helper.
 */
const removeTree = (root: string): void => {
  fs.readdirSync(root, { withFileTypes: true }).forEach((entry) => {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) removeTree(entryPath);
    else fs.unlinkSync(entryPath);
  });
  fs.rmdirSync(root);
};

describe('ReactoryFileService — file access', () => {
  let ReactoryFileService: any;
  let tmpRoot: string;
  let originalAppDataRoot: string | undefined;

  beforeAll(() => {
    // process.env is process-wide and jest reuses a worker across test files:
    // restore it, as the sibling ReactoryFileService suites do, so no later
    // suite in this worker inherits a temp APP_DATA_ROOT.
    originalAppDataRoot = process.env.APP_DATA_ROOT;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rfs-access-'));
    process.env.APP_DATA_ROOT = tmpRoot;
    fs.mkdirSync(path.join(tmpRoot, 'files'), { recursive: true });
    // APP_DATA_ROOT is destructured at module load, so set it before requiring.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ReactoryFileService = require('../ReactoryFileService').ReactoryFileService;
  });

  afterAll(() => {
    removeTree(tmpRoot);
    if (originalAppDataRoot === undefined) delete process.env.APP_DATA_ROOT;
    else process.env.APP_DATA_ROOT = originalAppDataRoot;
  });

  beforeEach(() => {
    mockFindOne.mockReset();
  });

  const serviceFor = (ctx: any) => new ReactoryFileService({}, ctx);

  describe('getFileModel', () => {
    it('lets a non-ADMIN owner read their own file (legacy `owner` field)', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), uploadedBy: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel(FILE_ID);

      expect(result).toBe(file);
    });

    it('counts `uploadedBy` as ownership when `owner` is absent', async () => {
      const file = makeFile({ uploadedBy: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel(FILE_ID);

      expect(result).toBe(file);
    });

    it('matches ownership when `owner` is a populated document', async () => {
      const file = makeFile({ owner: { _id: new ObjectId(OWNER_ID), firstName: 'Olivia' } });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel(FILE_ID);

      expect(result).toBe(file);
    });

    it('answers null to a non-owner, non-ADMIN caller for a private file — no throw', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), uploadedBy: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OTHER_ID)).getFileModel(FILE_ID);

      expect(result).toBeNull();
    });

    it('gives an ADMIN the model of somebody else\'s private file', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), uploadedBy: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      // ADMIN only: the gate must not depend on the user also holding USER.
      const result = await serviceFor(makeCtx(['ADMIN'], OTHER_ID)).getFileModel(FILE_ID);

      expect(result).toBe(file);
    });

    it('gives a non-owner the file when public === true', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), public: true });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OTHER_ID)).getFileModel(FILE_ID);

      expect(result).toBe(file);
    });

    it('gives a non-owner the file when published === true', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), published: true });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OTHER_ID)).getFileModel(FILE_ID);

      expect(result).toBe(file);
    });

    it('lets a student read another user\'s published file — the FILE lesson path', async () => {
      const file = makeFile({
        owner: new ObjectId(OWNER_ID),
        uploadedBy: new ObjectId(OWNER_ID),
        published: true,
      });
      stubFindOneWith(file);

      const student = makeCtx(['USER'], OTHER_ID);
      const result = await serviceFor(student).getFileModel(FILE_ID);

      expect(result).toBe(file);
      expect(result.filename).toBe('lesson.pdf');
    });

    it('refuses a signed-in caller who does not hold USER', () => {
      stubFindOneWith(makeFile({ owner: new ObjectId(OTHER_ID) }));

      // The decorator refuses before the method body: it throws from the wrapper
      // itself, so the call throws synchronously rather than rejecting.
      expect(() => serviceFor(makeCtx([], OTHER_ID)).getFileModel(FILE_ID))
        .toThrow(InsufficientPermissions);

      expect(mockFindOne).not.toHaveBeenCalled();
    });

    it('answers null for an id that is not an ObjectId without a query', async () => {
      const result = await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel('not-an-object-id');

      expect(result).toBeNull();
      expect(mockFindOne).not.toHaveBeenCalled();
    });

    it('answers null when the id resolves to nothing', async () => {
      stubFindOneWith(null);

      const result = await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel(FILE_ID);

      expect(result).toBeNull();
    });

    it('answers null to a caller with no user id at all (no owner can match)', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), uploadedBy: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      // The decorator only rejects user === null, so a context with no user
      // reaches the body: nobody owns the file and it stays private.
      const noUser: any = makeCtx(['USER'], OWNER_ID);
      noUser.user = {};

      expect(await serviceFor(noUser).getFileModel(FILE_ID)).toBeNull();
    });

    it('still gives that caller a public file', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID), public: true });
      stubFindOneWith(file);

      const noUser: any = makeCtx(['USER'], OWNER_ID);
      noUser.user = {};

      expect(await serviceFor(noUser).getFileModel(FILE_ID)).toBe(file);
    });

    it('owns nothing when the owner field carries no usable id', async () => {
      // Broken legacy rows: an empty owner string, and a populated document
      // with a null _id. Neither may match the caller.
      const emptyOwner = makeFile({ owner: '', uploadedBy: '' });
      stubFindOneWith(emptyOwner);
      expect(await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel(FILE_ID)).toBeNull();

      const nullIdOwner = makeFile({ owner: { _id: null }, uploadedBy: { _id: null } });
      stubFindOneWith(nullIdOwner);
      expect(await serviceFor(makeCtx(['USER'], OWNER_ID)).getFileModel(FILE_ID)).toBeNull();
    });
  });


  describe('deleteFile', () => {
    const writeFile = (filename: string): any => {
      const filePath = path.join(tmpRoot, 'files', filename);
      fs.writeFileSync(filePath, 'lesson content');
      return makeFile({ filename, path: 'files' });
    };

    it('lets the owner delete their own file', () => {
      const file = writeFile('owned.pdf');
      file.owner = new ObjectId(OWNER_ID);

      const result = serviceFor(makeCtx(['USER'], OWNER_ID)).deleteFile(file as any);

      expect(result).toBe(true);
      expect(fs.existsSync(path.join(tmpRoot, 'files', file.filename))).toBe(false);
    });

    it('refuses a non-owner, non-admin with InsufficientPermissions and keeps the file', () => {
      const file = writeFile('protected.pdf');
      file.owner = new ObjectId(OWNER_ID);
      file.uploadedBy = new ObjectId(OWNER_ID);

      expect(() => serviceFor(makeCtx(['USER'], OTHER_ID)).deleteFile(file as any))
        .toThrow(InsufficientPermissions);
      expect(fs.existsSync(path.join(tmpRoot, 'files', file.filename))).toBe(true);
    });

    it('lets an ADMIN delete a file they do not own', () => {
      const file = writeFile('admin-deletes.pdf');
      file.owner = new ObjectId(OWNER_ID);

      const result = serviceFor(makeCtx(['ADMIN'], OTHER_ID)).deleteFile(file as any);

      expect(result).toBe(true);
      expect(fs.existsSync(path.join(tmpRoot, 'files', file.filename))).toBe(false);
    });

    it('lets a DEVELOPER delete a file they do not own', () => {
      const file = writeFile('developer-deletes.pdf');
      file.owner = new ObjectId(OWNER_ID);

      const result = serviceFor(makeCtx(['DEVELOPER'], OTHER_ID)).deleteFile(file as any);

      expect(result).toBe(true);
      expect(fs.existsSync(path.join(tmpRoot, 'files', file.filename))).toBe(false);
    });

    it('counts uploadedBy as ownership when deleting', () => {
      const file = writeFile('uploaded-by.pdf');
      file.uploadedBy = new ObjectId(OWNER_ID);

      const result = serviceFor(makeCtx(['USER'], OWNER_ID)).deleteFile(file as any);

      expect(result).toBe(true);
    });
  });

  describe('setFileAccess', () => {
    it('lets the owner mark their file public and persists the flag', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      const result = await serviceFor(makeCtx(['USER'], OWNER_ID))
        .setFileAccess(FILE_ID, { public: true });

      expect(result).toBe(file);
      expect(file.public).toBe(true);
      expect(file.published).toBe(false);
      expect(file.save).toHaveBeenCalledTimes(1);
    });

    it('lets an ADMIN publish somebody else\'s file', async () => {
      const file = makeFile({ owner: new ObjectId(OTHER_ID) });
      stubFindOneWith(file);

      await serviceFor(makeCtx(['ADMIN'], OWNER_ID))
        .setFileAccess(FILE_ID, { published: true });

      expect(file.published).toBe(true);
      expect(file.save).toHaveBeenCalledTimes(1);
    });

    it('refuses a non-owner, non-admin and does not save', async () => {
      const file = makeFile({ owner: new ObjectId(OWNER_ID) });
      stubFindOneWith(file);

      await expect(
        serviceFor(makeCtx(['USER'], OTHER_ID)).setFileAccess(FILE_ID, { public: true })
      ).rejects.toBeInstanceOf(InsufficientPermissions);

      expect(file.public).toBe(false);
      expect(file.save).not.toHaveBeenCalled();
    });

    it('answers null when the id does not resolve', async () => {
      stubFindOneWith(null);

      const result = await serviceFor(makeCtx(['USER'], OWNER_ID))
        .setFileAccess(FILE_ID, { public: true });

      expect(result).toBeNull();
    });

    it('a tutor publishing a file makes it readable to a student', async () => {
      const file = makeFile({
        owner: new ObjectId(OWNER_ID),
        uploadedBy: new ObjectId(OWNER_ID),
      });
      stubFindOneWith(file);

      const tutor = serviceFor(makeCtx(['USER'], OWNER_ID));
      const student = serviceFor(makeCtx(['USER'], OTHER_ID));

      expect(await student.getFileModel(FILE_ID)).toBeNull();

      await tutor.setFileAccess(FILE_ID, { published: true });

      expect(await student.getFileModel(FILE_ID)).toBe(file);
    });
  });

  describe('the @roles template the owner check used to live in', () => {
    // The exact expression that guarded getFileModel / deleteFile. It is kept
    // here as a probe, evaluated by the real decorator, to record why the check
    // could never pass and to keep it from coming back.
    class Probe {
      context: any;
      constructor(context: any) {
        this.context = context;
      }

      @roles(['ADMIN', '${arguments[0].owner._id === context.user._id}'])
      read(id: any) {
        return 'read';
      }
    }

    it('refuses the file owner: arguments[0] is the id string, not the file', () => {
      const ownerCtx = makeCtx(['USER'], OWNER_ID);

      expect(() => new Probe(ownerCtx).read(FILE_ID)).toThrow(InsufficientPermissions);
    });

    it('admits ADMIN — the only caller that ever got through', () => {
      const adminCtx = makeCtx(['ADMIN'], OTHER_ID);

      expect(new Probe(adminCtx).read(FILE_ID)).toBe('read');
    });
  });
});
