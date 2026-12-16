import { ReactoryEnvironmentService } from '../ReactoryEnvironmentService';
import coreEnv from '../../env';

const PLAIN = 'REACTORY_ENVIRONMENT_TEST_PLAIN';
const HIDDEN = 'REACTORY_ENVIRONMENT_TEST_HIDDEN';

const setup = (roles: string[] = ['ADMIN']) => {
  const logAuditEvent = jest.fn().mockResolvedValue({});
  const context: any = {
    user: { _id: 'user-1' },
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
