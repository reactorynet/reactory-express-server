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
 * UserService.removeUserMembership enforces the membership partner's authority
 * itself, so a direct service call (a macro, a script, another service) is as
 * guarded as the GraphQL mutation.
 */

const PARTNER_A = new ObjectId();
const PARTNER_B = new ObjectId();

const callerWith = (memberships: Array<{ clientId: ObjectId; roles: string[] }>, roles: string[] = []) => ({
  _id: new ObjectId(),
  roles,
  memberships: memberships.map((m) => ({ _id: new ObjectId(), enabled: true, organizationId: null, businessUnitId: null, ...m })),
});

const targetWith = (clientId: ObjectId) => {
  const membership = { _id: new ObjectId(), clientId, roles: ['USER'] };
  const memberships: any = [membership];
  memberships.remove = jest.fn();
  return { membership, user: { _id: new ObjectId(), memberships, save: jest.fn(async () => undefined) } };
};

const buildService = (user: any, partner = PARTNER_A): UserService =>
  new UserService({} as any, {
    user,
    partner: { _id: partner, name: 'reactory' },
    state: {},
    log: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    getService: jest.fn(),
    // The service must not rely on a role held in the request's partner.
    hasRole: jest.fn(() => false),
  } as any);

describe('UserService.removeUserMembership', () => {
  beforeEach(() => jest.clearAllMocks());

  it('refuses a caller who does not administer the membership partner', async () => {
    const { user, membership } = targetWith(PARTNER_B);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]));

    await expect(service.removeUserMembership(user._id, membership._id)).rejects.toThrow(/not an administrator of partner/);
    expect(user.memberships.remove).not.toHaveBeenCalled();
    expect(user.save).not.toHaveBeenCalled();
  });

  it('refuses a caller with no user on the context', async () => {
    const { user, membership } = targetWith(PARTNER_A);
    UserModel.findById.mockResolvedValue(user);

    await expect(buildService(null).removeUserMembership(user._id, membership._id)).rejects.toThrow(/authenticated user/);
    expect(user.save).not.toHaveBeenCalled();
  });

  it('lets an administrator of the membership partner remove it from another partner\'s request', async () => {
    const { user, membership } = targetWith(PARTNER_B);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_B, roles: ['ADMIN'] }]), PARTNER_A);

    const result = await service.removeUserMembership(user._id, membership._id);

    expect(result.success).toBe(true);
    expect(user.memberships.remove).toHaveBeenCalledWith(membership._id);
    expect(user.save).toHaveBeenCalled();
  });

  it('lets a system administrator remove any membership', async () => {
    const { user, membership } = targetWith(PARTNER_B);
    UserModel.findById.mockResolvedValue(user);

    const result = await buildService(callerWith([], ['SYSADMIN'])).removeUserMembership(user._id, membership._id);

    expect(result.success).toBe(true);
  });

  it('reports a missing membership without saving', async () => {
    const { user } = targetWith(PARTNER_A);
    UserModel.findById.mockResolvedValue(user);

    const result = await buildService(callerWith([], ['SYSADMIN'])).removeUserMembership(user._id, new ObjectId());

    expect(result).toEqual({ success: false, message: 'Membership not found' });
    expect(user.save).not.toHaveBeenCalled();
  });
});
