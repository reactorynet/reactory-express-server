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

/** Audit writes the current test started and may not have finished. */
const openAudits: Array<() => void> = [];

/** An audit write that finishes when the test says so. */
const pendingAudit = () => {
  let succeed!: () => void;
  let fail!: (error: Error) => void;
  const write = new Promise<void>((resolve, reject) => {
    succeed = resolve;
    fail = reject;
  });
  openAudits.push(succeed);
  return { write, succeed, fail };
};

/** Lets every change that is not waiting on something run as far as it can. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * How a change ended. Taken as soon as the change starts, so a change that
 * fails while the test waits for another one fails the test, not the run.
 */
const outcome = <T>(change: Promise<T>) =>
  change.then(
    (value) => ({ value, error: undefined as Error | undefined }),
    (error: Error) => ({ value: undefined as T | undefined, error }),
  );

beforeEach(() => {
  mockApplications.mockReset().mockResolvedValue([{ _id: 'app-1' }, { _id: 'app-2' }]);
});

afterEach(async () => {
  // Changes of one variable wait for each other in every service instance, so
  // a change a failed test left waiting would hold up the next test's changes.
  openAudits.splice(0).forEach((succeed) => succeed());
  await settle();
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

  // Each change below comes through its own service instance, as two requests would.
  describe('changes that overlap', () => {
    it('keeps a recorded change when an earlier change of the same variable cannot be recorded', async () => {
      process.env[PLAIN] = 'old';
      const first = setup();
      const audit = pendingAudit();
      first.logAuditEvent.mockReturnValueOnce(audit.write);
      const second = setup();

      const failed = outcome(first.service.setVariable(PLAIN, 'first'));
      const recorded = outcome(second.service.setVariable(PLAIN, 'second'));
      await settle();
      audit.fail(new Error('database is down'));

      expect((await failed).error?.message).toMatch(/was not changed/);
      expect(await recorded).toMatchObject({ value: { key: PLAIN, value: 'second' } });
      expect(process.env[PLAIN]).toBe('second');
      // The second change starts from the value the undone change put back.
      expect(second.logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ before: { key: PLAIN, value: 'old' }, after: { key: PLAIN, value: 'second' } }),
      );
    });

    it('runs the changes of one variable one after another, in order', async () => {
      process.env[PLAIN] = 'old';
      const first = setup();
      const audit = pendingAudit();
      first.logAuditEvent.mockReturnValueOnce(audit.write);
      const second = setup();
      const third = setup();

      const changes = [
        outcome(first.service.setVariable(PLAIN, 'first')),
        outcome(second.service.setVariable(PLAIN, 'second')),
        outcome(third.service.setVariable(PLAIN, 'third')),
      ];
      await settle();
      expect(process.env[PLAIN]).toBe('first');
      expect(second.logAuditEvent).not.toHaveBeenCalled();
      expect(third.logAuditEvent).not.toHaveBeenCalled();

      audit.succeed();
      expect((await Promise.all(changes)).map(({ error }) => error)).toEqual([undefined, undefined, undefined]);
      expect(process.env[PLAIN]).toBe('third');
      expect(second.logAuditEvent.mock.calls[0][0]).toMatchObject({
        before: { value: 'first' },
        after: { value: 'second' },
      });
      expect(third.logAuditEvent.mock.calls[0][0]).toMatchObject({
        before: { value: 'second' },
        after: { value: 'third' },
      });
    });

    it('does not hold up a change of another variable', async () => {
      const slow = setup();
      const audit = pendingAudit();
      slow.logAuditEvent.mockReturnValueOnce(audit.write);
      const other = setup();

      const waiting = outcome(slow.service.setVariable(PLAIN, 'slow'));
      let otherDone = false;
      const done = outcome(other.service.setVariable(HIDDEN, 'other')).then((result) => {
        otherDone = true;
        return result;
      });
      await settle();
      expect(otherDone).toBe(true);
      expect(process.env[HIDDEN]).toBe('other');

      audit.succeed();
      expect((await Promise.all([waiting, done])).map(({ error }) => error)).toEqual([undefined, undefined]);
      expect(process.env[PLAIN]).toBe('slow');
    });

    it('frees the variable when a change throws', async () => {
      process.env[PLAIN] = 'old';
      const broken = setup();
      const audit = pendingAudit();
      broken.logAuditEvent.mockReturnValueOnce(audit.write);
      // An error the change does not turn into its own message.
      broken.context.error.mockImplementation(() => {
        throw new Error('the log is unavailable');
      });
      const queued = setup();

      const thrown = outcome(broken.service.setVariable(PLAIN, 'broken'));
      const next = outcome(queued.service.setVariable(PLAIN, 'queued'));
      await settle();
      audit.fail(new Error('database is down'));

      expect((await thrown).error?.message).toBe('the log is unavailable');
      expect(await next).toMatchObject({ value: { value: 'queued' } });
      expect(queued.logAuditEvent.mock.calls[0][0]).toMatchObject({ before: { value: 'old' } });

      // A change that comes after all of them is not held up either.
      await expect(setup().service.setVariable(PLAIN, 'later')).resolves.toMatchObject({ value: 'later' });
      expect(process.env[PLAIN]).toBe('later');
    });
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
