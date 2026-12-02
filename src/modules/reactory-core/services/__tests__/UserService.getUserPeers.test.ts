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

jest.mock('@reactory/server-modules/reactory-core/models/Organigram', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));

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
const OrganigramModel: any = require('@reactory/server-modules/reactory-core/models/Organigram').default;

/**
 * UserService.getUserPeers: who may read a user's organigram. Its old @roles
 * templates never rendered to "true", so everyone was refused.
 */

const PARTNER_A = new ObjectId();
const PARTNER_B = new ObjectId();
const ORG = new ObjectId();
const TARGET_ID = new ObjectId();

type MembershipSeed = { clientId: ObjectId; roles: string[] };

const callerWith = (memberships: MembershipSeed[], roles: string[] = [], id = new ObjectId()) => ({
  _id: id,
  roles,
  memberships: memberships.map((m) => ({
    _id: new ObjectId(),
    enabled: true,
    organizationId: null,
    businessUnitId: null,
    ...m,
  })),
});

const serviceFor = (user: any): UserService => {
  const context = {
    user,
    partner: { _id: PARTNER_A, name: 'reactory' },
    state: {},
    log: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    colors: { green: (s: string) => s },
    getService: jest.fn(),
    hasRole: jest.fn(() => false),
  };
  return new UserService({} as any, context as any);
};

const organigram = {
  _id: new ObjectId(),
  user: TARGET_ID,
  organization: ORG,
  peers: [] as unknown[],
};

describe('UserService.getUserPeers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The target is in ORG through PARTNER_A.
    const target = {
      _id: TARGET_ID,
      memberships: [{
        _id: new ObjectId(),
        clientId: PARTNER_A,
        organizationId: ORG,
        roles: ['USER'],
      }],
    };
    UserModel.findById.mockReturnValue({ exec: jest.fn(async () => target) });
    // The service awaits Organigram.findOne(...).then(), so hand back a thenable.
    const found = Promise.resolve(organigram);
    OrganigramModel.findOne.mockReturnValue({ then: found.then.bind(found) });
  });

  it('lets the user read their own peers', async () => {
    const self = callerWith([{ clientId: PARTNER_A, roles: ['USER'] }], [], TARGET_ID);
    await expect(serviceFor(self).getUserPeers(TARGET_ID, ORG)).resolves.toBe(organigram);
  });

  it('lets an administrator of the partner the user is in that organization through', async () => {
    const admin = callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]);
    await expect(serviceFor(admin).getUserPeers(TARGET_ID, ORG)).resolves.toBe(organigram);
  });

  it('lets a system administrator', async () => {
    const sysadmin = callerWith([], ['SYSADMIN']);
    await expect(serviceFor(sysadmin).getUserPeers(TARGET_ID, ORG)).resolves.toBe(organigram);
  });

  it('refuses an administrator of another partner', async () => {
    const otherAdmin = callerWith([{ clientId: PARTNER_B, roles: ['ADMIN'] }]);
    await expect(serviceFor(otherAdmin).getUserPeers(TARGET_ID, ORG)).rejects.toThrow('may not view the peers');
    expect(OrganigramModel.findOne).not.toHaveBeenCalled();
  });

  it('refuses a plain member of the same partner', async () => {
    const member = callerWith([{ clientId: PARTNER_A, roles: ['USER'] }]);
    await expect(serviceFor(member).getUserPeers(TARGET_ID, ORG)).rejects.toThrow('may not view the peers');
  });

  it('returns null without a user or organization', async () => {
    const admin = callerWith([{ clientId: PARTNER_A, roles: ['ADMIN'] }]);
    await expect(serviceFor(admin).getUserPeers(null as any, ORG)).resolves.toBeNull();
    await expect(serviceFor(admin).getUserPeers(TARGET_ID, null as any)).resolves.toBeNull();
  });
});
