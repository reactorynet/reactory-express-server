import { ObjectId } from 'mongodb';
import UserService from '../UserService';

jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

// `clients` is loaded from YAML client configs at import time; irrelevant here.
jest.mock('@reactory/server-core/data', () => ({ clients: [] }));

jest.mock('@reactory/server-modules/reactory-core/models/User', () => {
  const User: any = jest.fn();
  User.findOneAndUpdate = jest.fn();
  User.findById = jest.fn();
  User.findOne = jest.fn();
  User.find = jest.fn();
  User.countDocuments = jest.fn();
  return { __esModule: true, default: User };
});

jest.mock('@reactory/server-modules/reactory-core/models/Organization', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('@reactory/server-modules/reactory-core/models/ReactoryClient', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('@reactory/server-modules/reactory-core/models/Region', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('@reactory/server-modules/reactory-core/models/Team', () => ({
  __esModule: true,
  default: jest.fn(),
}));

const UserModel: any = require('@reactory/server-modules/reactory-core/models/User').default;

/**
 * UserService.getUsersByClientMembership (Application → Users) returns each
 * user with only the requested client's memberships. A membership without a
 * clientId must not fail the whole list.
 */

const CLIENT = new ObjectId();
const OTHER = new ObjectId();

const buildService = (): UserService =>
  new UserService({} as any, {
    user: { _id: new ObjectId() },
    partner: { _id: CLIENT, name: 'reactory' },
    state: {},
    log: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    getService: jest.fn(),
    hasRole: jest.fn(() => false),
  } as any);

const answerFind = (users: any[]) => {
  UserModel.countDocuments.mockResolvedValue(users.length);
  const chain: any = {};
  chain.limit = jest.fn(() => chain);
  chain.skip = jest.fn(() => chain);
  chain.sort = jest.fn(() => chain);
  chain.exec = jest.fn(async () => users);
  UserModel.find.mockReturnValue(chain);
};

describe('UserService.getUsersByClientMembership', () => {
  beforeEach(() => jest.clearAllMocks());

  it('keeps only the requested client\'s memberships', async () => {
    const user = {
      _id: new ObjectId(),
      memberships: [
        { _id: new ObjectId(), clientId: CLIENT, roles: ['USER'] },
        { _id: new ObjectId(), clientId: OTHER, roles: ['ADMIN'] },
      ],
    };
    answerFind([user]);

    const result = await buildService().getUsersByClientMembership(CLIENT.toString());

    expect(result.totalUsers).toBe(1);
    expect(result.users[0].memberships.map((m: any) => m.roles)).toEqual([['USER']]);
  });

  it('skips memberships without a clientId instead of failing the list', async () => {
    const user = {
      _id: new ObjectId(),
      memberships: [
        { _id: new ObjectId(), roles: ['USER'] },
        null,
        { _id: new ObjectId(), clientId: CLIENT, roles: ['USER', 'DEVELOPER'] },
      ],
    };
    answerFind([user]);

    const result = await buildService().getUsersByClientMembership(CLIENT.toString());

    expect(result.users).toHaveLength(1);
    expect(result.users[0].memberships.map((m: any) => m.roles)).toEqual([['USER', 'DEVELOPER']]);
  });
});
