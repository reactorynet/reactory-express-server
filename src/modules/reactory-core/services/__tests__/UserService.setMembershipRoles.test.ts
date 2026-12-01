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
 * UserService.setMembershipRoles (ReactoryCoreSetRolesForMembership) checks
 * authority over the membership's own partner, and only a system administrator
 * may add or remove platform roles.
 */

const PARTNER_A = new ObjectId();
const PARTNER_B = new ObjectId();

const callerWith = (memberships: Array<{ clientId: ObjectId; roles: string[] }>, roles: string[] = []) => ({
  _id: new ObjectId(),
  roles,
  memberships: memberships.map((m) => ({ _id: new ObjectId(), enabled: true, organizationId: null, businessUnitId: null, ...m })),
});

const targetWith = (clientId: ObjectId, roles: string[] = ['USER']) => {
  const membership: any = { _id: new ObjectId(), clientId, roles: [...roles] };
  return {
    membership,
    user: { _id: new ObjectId(), memberships: [membership], save: jest.fn(async () => undefined), markModified: jest.fn() },
  };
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
    // Authority must not depend on a role held in the request's partner.
    hasRole: jest.fn(() => false),
  } as any);

describe('UserService.setMembershipRoles', () => {
  beforeEach(() => jest.clearAllMocks());

  it('lets an administrator of the membership partner replace its roles', async () => {
    const { user, membership } = targetWith(PARTNER_B);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_B, roles: ['ADMIN'] }]), PARTNER_A);

    const result = await service.setMembershipRoles(user._id, membership._id, ['USER', 'DEVELOPER', 'DEVELOPER', ' ']);

    expect(result.success).toBe(true);
    expect(membership.roles).toEqual(['USER', 'DEVELOPER']);
    expect(user.save).toHaveBeenCalled();
  });

  it('refuses a caller who does not administer the membership partner', async () => {
    const { user, membership } = targetWith(PARTNER_B);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]));

    await expect(service.setMembershipRoles(user._id, membership._id, ['USER', 'ADMIN']))
      .rejects.toThrow(/not an administrator of partner/);
    expect(membership.roles).toEqual(['USER']);
    expect(user.save).not.toHaveBeenCalled();
  });

  it('refuses a partner admin granting a platform role', async () => {
    const { user, membership } = targetWith(PARTNER_A);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]));

    await expect(service.setMembershipRoles(user._id, membership._id, ['USER', 'SYSADMIN']))
      .rejects.toThrow(/system administrator/);
    expect(user.save).not.toHaveBeenCalled();
  });

  it('refuses a partner admin removing a platform role', async () => {
    const { user, membership } = targetWith(PARTNER_A, ['USER', 'SYSADMIN']);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]));

    await expect(service.setMembershipRoles(user._id, membership._id, ['USER']))
      .rejects.toThrow(/Only a system administrator may remove \[SYSADMIN\]/);
    expect(membership.roles).toEqual(['USER', 'SYSADMIN']);
  });

  it('lets a partner admin keep an existing platform role while changing others', async () => {
    const { user, membership } = targetWith(PARTNER_A, ['USER', 'SYSADMIN']);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]));

    const result = await service.setMembershipRoles(user._id, membership._id, ['USER', 'SYSADMIN', 'DEVELOPER']);

    expect(result.success).toBe(true);
    expect(membership.roles).toEqual(['USER', 'SYSADMIN', 'DEVELOPER']);
  });

  it('lets a system administrator grant and remove platform roles', async () => {
    const { user, membership } = targetWith(PARTNER_B, ['USER', 'SYSADMIN']);
    UserModel.findById.mockResolvedValue(user);
    const service = buildService(callerWith([], ['SYSADMIN']));

    const result = await service.setMembershipRoles(user._id, membership._id, ['USER', 'DEVELOPER']);

    expect(result.success).toBe(true);
    expect(membership.roles).toEqual(['USER', 'DEVELOPER']);
  });

  it('rejects an empty role list without saving', async () => {
    const { user, membership } = targetWith(PARTNER_A);
    UserModel.findById.mockResolvedValue(user);

    const result = await buildService(callerWith([], ['SYSADMIN'])).setMembershipRoles(user._id, membership._id, ['', ' ']);

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/at least one role/);
    expect(user.save).not.toHaveBeenCalled();
  });

  it('reports a missing membership', async () => {
    const { user } = targetWith(PARTNER_A);
    UserModel.findById.mockResolvedValue(user);

    const result = await buildService(callerWith([], ['SYSADMIN'])).setMembershipRoles(user._id, new ObjectId(), ['USER']);

    expect(result).toEqual({ success: false, message: 'Membership not found' });
  });
});
