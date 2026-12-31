/**
 * Per-file ACL — the share model that the CDN exposure fix (P1) introduced.
 *
 * Ticket: REACTORY-302016408/20261231/4075309483
 *
 * Until now a file was readable by "every signed-in user" (`public`) or "nobody
 * but the owner": sharing with ONE person was not expressible at all. The ACL
 * record (`permissions`: usersIncluded / roles / partnersIncluded) already
 * existed as a GraphQL DTO but was never stored or consulted.
 *
 * These tests pin the posture the ticket asks for:
 *   - owner-only by default (no ACL entry => no grant),
 *   - an explicit grant is honoured for that user only,
 *   - a revoked grant stops working,
 *   - the evaluation FAILS CLOSED when the lookup cannot run,
 *   - the GraphQL read path (`ReactoryFileService.canReadFile`) and the
 *     served-asset path (`isFileSharedWith`) agree, because they share this one
 *     function.
 */

import { ObjectId } from 'mongodb';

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
    db: { readyState: 1 },
    findOne: (...args: any[]) => mockFindOne(...args),
  },
}));

const OWNER_ID = '507f1f77bcf86cd799439012';
const OTHER_ID = '507f1f77bcf86cd799439013';
const THIRD_ID = '507f1f77bcf86cd799439014';
const FILE_ID = '507f1f77bcf86cd799439011';

/** `findOne(...)` that satisfies both `.exec()` and `.lean()` call styles. */
const stubFindOneWith = (doc: any) => {
  mockFindOne.mockReturnValue({
    exec: () => Promise.resolve(doc),
    lean: () => Promise.resolve(doc),
  });
};

describe('FileAccessControl — per-file ACL', () => {
  let fileAclGrantsUser: any;
  let isFileSharedWith: any;
  let findCataloguedFile: any;
  let CoreFileModel: any;

  beforeAll(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const accessControl = require('../FileAccessControl');
    fileAclGrantsUser = accessControl.fileAclGrantsUser;
    isFileSharedWith = accessControl.isFileSharedWith;
    findCataloguedFile = accessControl.findCataloguedFile;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    CoreFileModel = require('@reactory/server-modules/reactory-core/models/CoreFile').default;
  });

  beforeEach(() => {
    mockFindOne.mockReset();
    CoreFileModel.db = { readyState: 1 };
  });

  describe('fileAclGrantsUser', () => {
    it('grants nothing when the file has no ACL (owner-only default)', () => {
      expect(fileAclGrantsUser({}, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
      expect(fileAclGrantsUser({ permissions: [] }, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
      expect(fileAclGrantsUser(null as any, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
    });

    it('grants a user the ACL explicitly includes', () => {
      const file = { permissions: [{ usersIncluded: [new ObjectId(OTHER_ID)] }] };
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(true);
      expect(fileAclGrantsUser(file, { userId: THIRD_ID, roles: ['USER'] })).toBe(false);
    });

    it('does NOT honour the removed misspelling `usersIndcluded`', () => {
      // The GraphQL DTO shipped with `usersIndcluded`. No query, resolver or
      // client ever selected it and the collection held no document carrying it,
      // so it was removed and `usersIncluded` is the only spelling. A record that
      // still carried the typo must grant nothing — revoking it silently would be
      // worse than ignoring it.
      const file = { permissions: [{ usersIndcluded: [new ObjectId(OTHER_ID)] }] };
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
    });

    it('lets an exclusion win over an inclusion', () => {
      const file = {
        permissions: [{
          usersIncluded: [new ObjectId(OTHER_ID)],
          usersExcluded: [new ObjectId(OTHER_ID)],
        }],
      };
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
    });

    it('grants on a role the caller holds, and not on one they do not', () => {
      const file = { permissions: [{ roles: ['DEVELOPER'] }] };
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['DEVELOPER'] })).toBe(true);
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
    });

    it('treats a USER role grant as the public flag it is', () => {
      const file = { permissions: [{ roles: ['USER'] }] };
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(true);
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: [] })).toBe(false);
    });

    it('accepts a single ACL object as well as an array', () => {
      const file = { permissions: { usersIncluded: [OTHER_ID] } };
      expect(fileAclGrantsUser(file, { userId: OTHER_ID })).toBe(true);
    });
  });

  describe('findCataloguedFile', () => {
    it('looks the file up by its folder plus its name', async () => {
      stubFindOneWith({ _id: FILE_ID, alias: 'secret.txt', permissions: [] });

      await findCataloguedFile('profiles/u1/files/p1/home/docs/secret.txt');

      expect(mockFindOne).toHaveBeenCalledTimes(1);
      const [query] = mockFindOne.mock.calls[0];
      const serialised = JSON.stringify(query);
      expect(serialised).toContain('profiles/u1/files/p1/home/docs');
      expect(serialised).toContain('secret.txt');
    });

    it('answers null for an empty path', async () => {
      expect(await findCataloguedFile('')).toBeNull();
      expect(mockFindOne).not.toHaveBeenCalled();
    });

    it('answers null when there is no live database connection', async () => {
      CoreFileModel.db = { readyState: 0 };
      stubFindOneWith({ _id: FILE_ID });

      expect(await findCataloguedFile('profiles/u1/home/secret.txt')).toBeNull();
      expect(mockFindOne).not.toHaveBeenCalled();
    });
  });

  describe('isFileSharedWith', () => {
    it('is true for an included user', async () => {
      stubFindOneWith({ _id: FILE_ID, permissions: [{ usersIncluded: [OTHER_ID] }] });

      await expect(
        isFileSharedWith({ relativePath: 'profiles/u1/home/secret.txt', userId: OTHER_ID }),
      ).resolves.toBe(true);
    });

    it('is false for everybody else', async () => {
      stubFindOneWith({ _id: FILE_ID, permissions: [{ usersIncluded: [OTHER_ID] }] });

      await expect(
        isFileSharedWith({ relativePath: 'profiles/u1/home/secret.txt', userId: THIRD_ID }),
      ).resolves.toBe(false);
    });

    it('is false when the file is not catalogued', async () => {
      stubFindOneWith(null);

      await expect(
        isFileSharedWith({ relativePath: 'profiles/u1/home/untracked.txt', userId: OTHER_ID }),
      ).resolves.toBe(false);
    });

    it('FAILS CLOSED when the lookup throws', async () => {
      mockFindOne.mockReturnValue({
        exec: () => Promise.reject(new Error('database down')),
        lean: () => Promise.reject(new Error('database down')),
      });

      await expect(
        isFileSharedWith({ relativePath: 'profiles/u1/home/secret.txt', userId: OTHER_ID }),
      ).resolves.toBe(false);
    });

    it('is false without a path or a user', async () => {
      await expect(isFileSharedWith({ relativePath: '', userId: OTHER_ID })).resolves.toBe(false);
      await expect(isFileSharedWith({ relativePath: 'a/b', userId: '' })).resolves.toBe(false);
    });
  });

  describe('ReactoryFileService.canReadFile agrees with the ACL', () => {
    let ReactoryFileService: any;

    beforeAll(() => {
      // APP_DATA_ROOT is destructured at module load.
      process.env.APP_DATA_ROOT = process.env.APP_DATA_ROOT || '/tmp';
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      ReactoryFileService = require('../ReactoryFileService').ReactoryFileService;
    });

    const makeCtx = (userId: string, rolesHeld: string[]): any => ({
      user: { _id: userId, roles: rolesHeld },
      partner: { _id: new ObjectId(), key: 'reactory' },
      hasRole: (role: string) => rolesHeld.includes(role),
      log: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    });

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

    it('lets the grantee read a file shared with them', async () => {
      stubFindOneWith(makeFile({
        owner: new ObjectId(OWNER_ID),
        permissions: [{ usersIncluded: [new ObjectId(OTHER_ID)] }],
      }));

      const service = new ReactoryFileService({}, makeCtx(OTHER_ID, ['USER']));
      await expect(service.getFileModel(FILE_ID)).resolves.toBeTruthy();
    });

    it('does not let a third party read it', async () => {
      stubFindOneWith(makeFile({
        owner: new ObjectId(OWNER_ID),
        permissions: [{ usersIncluded: [new ObjectId(OTHER_ID)] }],
      }));

      const service = new ReactoryFileService({}, makeCtx(THIRD_ID, ['USER']));
      await expect(service.getFileModel(FILE_ID)).resolves.toBeNull();
    });

    it('owner-only files stay owner-only', async () => {
      stubFindOneWith(makeFile({ owner: new ObjectId(OWNER_ID) }));

      const service = new ReactoryFileService({}, makeCtx(OTHER_ID, ['USER']));
      await expect(service.getFileModel(FILE_ID)).resolves.toBeNull();
    });
  });

  describe('ReactoryFileService share / revoke', () => {
    let ReactoryFileService: any;

    beforeAll(() => {
      process.env.APP_DATA_ROOT = process.env.APP_DATA_ROOT || '/tmp';
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      ReactoryFileService = require('../ReactoryFileService').ReactoryFileService;
    });

    const makeCtx = (userId: string, rolesHeld: string[]): any => ({
      user: { _id: userId, roles: rolesHeld },
      partner: { _id: new ObjectId(), key: 'reactory' },
      hasRole: (role: string) => rolesHeld.includes(role),
      log: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    });

    it('grants a share to one user, then revokes it cleanly', async () => {
      const file: any = {
        _id: FILE_ID,
        owner: new ObjectId(OWNER_ID),
        public: false,
        published: false,
        permissions: [],
        save: jest.fn().mockResolvedValue(undefined),
      };
      stubFindOneWith(file);

      const owner = new ReactoryFileService({}, makeCtx(OWNER_ID, ['USER']));

      await owner.shareFile(FILE_ID, { userIds: [OTHER_ID] });
      expect(file.permissions).toHaveLength(1);
      expect(file.permissions[0].usersIncluded.map(String)).toEqual([OTHER_ID]);
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(true);
      expect(fileAclGrantsUser(file, { userId: THIRD_ID, roles: ['USER'] })).toBe(false);

      await owner.revokeFileShare(FILE_ID, { userIds: [OTHER_ID] });
      expect(file.permissions).toHaveLength(0);
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
    });

    it('refuses a share by somebody who is neither the owner nor an ADMIN', async () => {
      stubFindOneWith({
        _id: FILE_ID,
        owner: new ObjectId(OWNER_ID),
        permissions: [],
        save: jest.fn().mockResolvedValue(undefined),
      });

      const stranger = new ReactoryFileService({}, makeCtx(OTHER_ID, ['USER']));
      await expect(stranger.shareFile(FILE_ID, { userIds: [THIRD_ID] })).rejects.toBeTruthy();
    });

    it('keeps an existing grant when the file is shared again', async () => {
      // A second share must ADD to the ACL entry, not replace the grantees that
      // are already on it.
      const file: any = {
        _id: FILE_ID,
        owner: new ObjectId(OWNER_ID),
        public: false,
        published: false,
        permissions: [{ usersIncluded: [new ObjectId(THIRD_ID)], roles: [] }],
        save: jest.fn().mockResolvedValue(undefined),
      };
      stubFindOneWith(file);

      const owner = new ReactoryFileService({}, makeCtx(OWNER_ID, ['USER']));
      await owner.shareFile(FILE_ID, { userIds: [OTHER_ID] });

      const entry = file.permissions[0];
      const included = entry.usersIncluded.map(String);
      expect(included).toContain(OTHER_ID);
      expect(included).toContain(THIRD_ID);
      expect(fileAclGrantsUser(file, { userId: THIRD_ID, roles: ['USER'] })).toBe(true);
      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(true);
    });

    it('keeps the other grantees when one share is revoked', async () => {
      const file: any = {
        _id: FILE_ID,
        owner: new ObjectId(OWNER_ID),
        permissions: [{
          usersIncluded: [new ObjectId(OTHER_ID), new ObjectId(THIRD_ID)],
          roles: [],
        }],
        save: jest.fn().mockResolvedValue(undefined),
      };
      stubFindOneWith(file);

      const owner = new ReactoryFileService({}, makeCtx(OWNER_ID, ['USER']));
      await owner.revokeFileShare(FILE_ID, { userIds: [OTHER_ID] });

      expect(fileAclGrantsUser(file, { userId: OTHER_ID, roles: ['USER'] })).toBe(false);
      // The other grantee is untouched and the entry survives.
      expect(fileAclGrantsUser(file, { userId: THIRD_ID, roles: ['USER'] })).toBe(true);
      expect(file.permissions).toHaveLength(1);
    });

    it('revoking with no users/roles clears every share', async () => {
      const file: any = {
        _id: FILE_ID,
        owner: new ObjectId(OWNER_ID),
        permissions: [{ usersIncluded: [new ObjectId(OTHER_ID)], roles: [] }],
        save: jest.fn().mockResolvedValue(undefined),
      };
      stubFindOneWith(file);

      const owner = new ReactoryFileService({}, makeCtx(OWNER_ID, ['USER']));
      await owner.revokeFileShare(FILE_ID, {});

      expect(file.permissions).toHaveLength(0);
    });
  });
});
