import { ReactoryEnvironmentService } from '../ReactoryEnvironmentService';
import coreEnv from '../../env';

const mockApplications = jest.fn();
jest.mock('../../models/ReactoryClient', () => ({
  __esModule: true,
  default: { find: () => ({ lean: () => ({ exec: () => mockApplications() }) }) },
}));

const PLAIN = 'REACTORY_ENVIRONMENT_TEST_PLAIN';
const HIDDEN = 'REACTORY_ENVIRONMENT_TEST_HIDDEN';

/** An administrator of each application given. */
const adminOf = (...applications: string[]) => ({
  _id: 'user-1',
  roles: [] as string[],
  memberships: applications.map((clientId) => ({ clientId, enabled: true, roles: ['USER', 'ADMIN'] })) as any[],
});

const setup = (roles: string[] = ['ADMIN'], user: any = adminOf('app-1', 'app-2')) => {
  const logAuditEvent = jest.fn().mockResolvedValue({});
  const context: any = {
    user,
    hasRole: (role: string) => roles.includes(role),
    modules: [
      {
        id: 'test-module',
        env: [
          { key: PLAIN, description: 'A plain variable' },
          { key: HIDDEN, description: 'A hidden variable', secret: true },
        ],
      },
    ],
    getService: jest.fn(() => ({ logAuditEvent })),
    info: jest.fn(),
    error: jest.fn(),
  };
  return { service: new ReactoryEnvironmentService({}, context), context, logAuditEvent };
};

beforeEach(() => {
  mockApplications.mockReset().mockResolvedValue([{ _id: 'app-1' }, { _id: 'app-2' }]);
});

afterEach(() => {
  delete process.env[PLAIN];
  delete process.env[HIDDEN];
});

describe('ReactoryEnvironmentService', () => {
  it('refuses users who are not administrators', async () => {
    const { service, logAuditEvent } = setup(['USER', 'DEVELOPER']);
    await expect((async () => service.listVariables())()).rejects.toThrow(/permissions/);
    await expect((async () => service.setVariable(PLAIN, 'x'))()).rejects.toThrow(/permissions/);
    expect(process.env[PLAIN]).toBeUndefined();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it('pages the variables', async () => {
    const { service } = setup();
    const first = await service.listVariables({ paging: { page: 1, pageSize: 1 } });
    expect(first.paging).toEqual({ page: 1, pageSize: 1, total: 2, hasNext: true });
    expect(first.variables.map(({ key }) => key)).toEqual([HIDDEN]);
    const second = await service.listVariables({ paging: { page: 2, pageSize: 1 } });
    expect(second.paging.hasNext).toBe(false);
    expect(second.variables.map(({ key }) => key)).toEqual([PLAIN]);
  });

  it('sets a variable and records the values', async () => {
    process.env[PLAIN] = 'old';
    const { service, logAuditEvent } = setup();
    const updated = await service.setVariable(PLAIN, 'new');
    expect(process.env[PLAIN]).toBe('new');
    expect(updated).toMatchObject({ key: PLAIN, value: 'new', isSet: true });
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'environment.variable.update',
        resourceType: 'EnvironmentVariable',
        resourceId: PLAIN,
        before: { key: PLAIN, value: 'old' },
        after: { key: PLAIN, value: 'new' },
      }),
    );
  });

  describe('who may change a variable', () => {
    const change = async (user: any) => {
      const { service, logAuditEvent } = setup(['ADMIN'], user);
      const result = service.setVariable(PLAIN, 'new');
      await result.catch(() => undefined);
      return { result, changed: process.env[PLAIN] === 'new', logAuditEvent };
    };

    it.each<[string, any]>([
      ['an administrator of every application', adminOf('app-1', 'app-2')],
      ['a system administrator', { _id: 'root', roles: ['SYSADMIN'], memberships: [] }],
      ['the system user', { _id: 'system', roles: ['SYSTEM'], memberships: [] }],
    ])('allows %s', async (_who, user) => {
      const { result, changed } = await change(user);
      await expect(result).resolves.toMatchObject({ key: PLAIN });
      expect(changed).toBe(true);
    });

    it.each<[string, any]>([
      ['an administrator of only one application', adminOf('app-1')],
      [
        'one whose other ADMIN role is in an organization',
        {
          ...adminOf('app-1'),
          memberships: [
            ...adminOf('app-1').memberships,
            { clientId: 'app-2', organizationId: 'org-1', enabled: true, roles: ['ADMIN'] },
          ],
        },
      ],
      [
        'one whose other membership is disabled',
        {
          ...adminOf('app-1'),
          memberships: [...adminOf('app-1').memberships, { clientId: 'app-2', enabled: false, roles: ['ADMIN'] }],
        },
      ],
      ['one with ADMIN only on the user itself', { _id: 'user-1', roles: ['ADMIN'], memberships: [] }],
    ])('refuses %s', async (_who, user) => {
      const { result, changed, logAuditEvent } = await change(user);
      await expect(result).rejects.toThrow(/every application on this server/);
      expect(changed).toBe(false);
      expect(logAuditEvent).not.toHaveBeenCalled();
    });

    it('allows the administrator of the only application', async () => {
      mockApplications.mockResolvedValue([{ _id: 'app-1' }]);
      expect((await change(adminOf('app-1'))).changed).toBe(true);
    });

    it('refuses when the applications cannot be read', async () => {
      mockApplications.mockRejectedValue(new Error('database is down'));
      expect((await change(adminOf('app-1', 'app-2'))).changed).toBe(false);
      mockApplications.mockResolvedValue([]);
      expect((await change(adminOf('app-1', 'app-2'))).changed).toBe(false);
    });

    it('still shows the variables to an administrator of one application', async () => {
      const { service } = setup(['ADMIN'], adminOf('app-1'));
      await expect(service.listVariables()).resolves.toMatchObject({ paging: { total: 2 } });
    });
  });

  it('never returns, records or logs the value of a secret', async () => {
    process.env[HIDDEN] = 'old-hidden-value';
    const { service, context, logAuditEvent } = setup();
    const updated = await service.setVariable(HIDDEN, 'new-hidden-value');
    expect(process.env[HIDDEN]).toBe('new-hidden-value');
    const seen = JSON.stringify([updated, logAuditEvent.mock.calls, context.info.mock.calls]);
    expect(seen).not.toContain('hidden-value');
    expect(logAuditEvent.mock.calls[0][0].after).toEqual({ key: HIDDEN, value: '[REDACTED]' });
  });

  it('refuses a variable that no module declares', async () => {
    const { service, logAuditEvent } = setup();
    await expect(service.setVariable('NODE_OPTIONS', '--inspect')).rejects.toThrow(/not an environment variable/);
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it('undoes a change that cannot be recorded', async () => {
    const { service, logAuditEvent } = setup();
    logAuditEvent.mockRejectedValue(new Error('database is down'));
    await expect(service.setVariable(PLAIN, 'new')).rejects.toThrow(/was not changed/);
    expect(PLAIN in process.env).toBe(false);

    process.env[PLAIN] = 'old';
    await expect(service.setVariable(PLAIN, 'new')).rejects.toThrow(/was not changed/);
    expect(process.env[PLAIN]).toBe('old');
  });
});

describe('the core module declarations', () => {
  it('declares each variable once, with a description', () => {
    const keys = coreEnv.map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(coreEnv.filter(({ description }) => !description)).toEqual([]);
  });

  it('gives no default for a secret', () => {
    expect(coreEnv.filter((entry) => entry.secret && entry.defaultValue)).toEqual([]);
  });
});
