import {
  buildClientConfigSyncSummary,
  describeClientConfigSync,
  resolveClientConfigStartupRetryPolicy,
  syncClientConfig,
} from '../statics';

jest.mock('@reactory/server-core/logging', () => ({
  debug: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));

// The client config the server would have loaded at startup. CoreData.clients is
// destructured once when statics.ts is imported, so the mock must be hoisted with
// jest.mock rather than installed per test.
jest.mock('@reactory/server-core/data', () => {
  const route = (key: string, path: string) => ({
    key,
    path,
    componentFqn: 'core.Page@1.0.0',
  });

  return {
    __esModule: true,
    default: {
      clients: [
        {
          key: 'booktutor',
          name: 'BookTutor',
          username: 'booktutor',
          email: 'tutorapp@booktutor.local',
          password: 'booktutor-password',
          salt: 'booktutor-salt',
          publicKey: 'booktutor-local-public-key',
          // installComponents / loadUsers resolve these at startup; a forced sync
          // must not write the raw config values into the stored document.
          components: [{ nameSpace: 'core', name: 'Page', version: '1.0.0' }],
          users: [{ email: 'student@booktutor.local', firstName: 'S', lastName: 'T' }],
          routes: [
            route('home', '/'),
            route('my-courses', '/courses'),
            route('course-outline', '/courses/:courseId/outline'),
          ],
          menus: [],
        },
      ],
    },
  };
});

// The startup lock is stubbed per test: the deferral/retry cases decide what
// acquireMasterLock returns and who inspectMasterLock reports as the holder.
jest.mock('../../../utils/MasterLock', () => {
  const actual = jest.requireActual('../../../utils/MasterLock');
  return {
    ...actual,
    acquireMasterLock: jest.fn(),
    inspectMasterLock: jest.fn(),
  };
});

import Menu from '../../Menu';
import ReactoryClientModel from '../index';

const logger = require('@reactory/server-core/logging');

const route = (key: string, path: string, extra: Record<string, unknown> = {}): any => ({
  key,
  path,
  componentFqn: 'core.Page@1.0.0',
  ...extra,
});

describe('client config startup retry policy', () => {
  it('defaults to one lock lease window', () => {
    expect(resolveClientConfigStartupRetryPolicy({})).toEqual({
      attempts: 20,
      delayMs: 15000,
    });
  });

  it('honours the environment overrides', () => {
    const policy = resolveClientConfigStartupRetryPolicy({
      REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS: '3',
      REACTORY_CLIENT_CONFIGURATION_RETRY_DELAY_MS: '500',
    } as unknown as NodeJS.ProcessEnv);

    expect(policy).toEqual({ attempts: 3, delayMs: 500 });
  });

  it('falls back to the defaults for values that cannot be used', () => {
    const policy = resolveClientConfigStartupRetryPolicy({
      REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS: 'not-a-number',
      REACTORY_CLIENT_CONFIGURATION_RETRY_DELAY_MS: '0',
    } as unknown as NodeJS.ProcessEnv);

    expect(policy).toEqual({ attempts: 20, delayMs: 15000 });
  });

  it('accepts 0 attempts, which disables the retry', () => {
    const policy = resolveClientConfigStartupRetryPolicy({
      REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS: '0',
    } as unknown as NodeJS.ProcessEnv);

    expect(policy.attempts).toBe(0);
  });
});

describe('client configuration sync summary', () => {
  it('reports the route counts the startup log is built from', () => {
    const summary = buildClientConfigSyncSummary(
      'booktutor',
      '6a71c9d42fc1308a71db844d',
      { added: 2, updated: 0, removed: 1, unchanged: 33, errors: [] } as any,
      { added: 0, updated: 4, removed: 0, errors: [] } as any
    );

    expect(summary.routes).toEqual({
      added: 2,
      updated: 0,
      removed: 1,
      unchanged: 33,
      errors: 0,
    });
    expect(summary.menus.updated).toBe(4);
    expect(summary.messages).toEqual([]);
    expect(describeClientConfigSync(summary)).toBe(
      'Client configuration sync for booktutor: routes +2 ~0 -1 =33, menus +0 ~4 -0'
    );
  });

  it('turns sync errors into readable messages', () => {
    const summary = buildClientConfigSyncSummary(
      'booktutor',
      null,
      { added: 0, updated: 0, removed: 0, unchanged: 0, errors: [{ routeKey: 'broken', error: 'bad path' }] } as any,
      null
    );

    expect(summary.routes.errors).toBe(1);
    expect(summary.messages).toEqual(['route broken: bad path']);
    expect(describeClientConfigSync(summary)).toContain('routes +0 ~0 -0 =0 (1 errors)');
  });
});

describe('forced client config sync', () => {
  const storedClient = (routes: any[]) => {
    const client: any = {
      _id: { toString: () => '6a71c9d42fc1308a71db844d' },
      key: 'booktutor',
      name: 'BookTutor',
      routes,
      menus: [],
      markModified: jest.fn(),
      validateSync: jest.fn(() => undefined),
    };
    client.save = jest.fn(function save() {
      return Promise.resolve(this);
    });
    return client;
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('adds the routes the configuration declares to the stored client document', async () => {
    const client = storedClient([route('home', '/'), route('my-courses', '/courses')]);
    jest.spyOn(ReactoryClientModel, 'findOne').mockReturnValue(Promise.resolve(client) as any);
    jest.spyOn(Menu, 'find').mockReturnValue({ lean: () => Promise.resolve([]) } as any);

    const summary = await syncClientConfig('booktutor');

    expect(summary.clientKey).toBe('booktutor');
    expect(summary.clientId).toBe('6a71c9d42fc1308a71db844d');
    expect(summary.routes.added).toBe(1);
    expect(summary.routes.removed).toBe(0);
    // The new config route is on the document that is saved.
    expect(client.routes.map((item: any) => item.key)).toEqual([
      'home',
      'my-courses',
      'course-outline',
    ]);
    expect(client.save).toHaveBeenCalled();
  });

  it('does not write the config component definitions over the stored component ids', async () => {
    const client = storedClient([route('home', '/')]);
    client.components = ['component-id'];
    jest.spyOn(ReactoryClientModel, 'findOne').mockReturnValue(Promise.resolve(client) as any);
    jest.spyOn(Menu, 'find').mockReturnValue({ lean: () => Promise.resolve([]) } as any);

    await syncClientConfig('booktutor');

    expect(client.components).toEqual(['component-id']);
    expect(client.users).toBeUndefined();
  });

  it('is reachable as a ReactoryClient static, which is what the mutation calls', () => {
    // The resolver ReactoryClientSyncConfig calls ReactoryClient.syncClientConfig.
    expect(typeof (ReactoryClientModel as any).syncClientConfig).toBe('function');
  });

  it('fails with a clear message for a client key that has no configuration', async () => {
    await expect(syncClientConfig('no-such-client')).rejects.toThrow(
      "No client configuration found for key 'no-such-client'"
    );
  });
});

describe('client configuration startup lock deferral', () => {
  // The startup lock is acquired once and, when another instance holds it, the
  // whole client configuration reconciliation is skipped for that boot. These
  // cases pin the deferral: the holder is reported, the retry re-attempts, the
  // attempt counter stops, a disabled retry schedules nothing and onShutdown
  // cancels a pending retry.
  const { default: statics } = require('../statics');
  const masterLockModule = require('../../../utils/MasterLock');

  const acuireSpy = masterLockModule.acquireMasterLock as jest.Mock;
  const inspectSpy = masterLockModule.inspectMasterLock as jest.Mock;

  const context: any = {
    state: {},
    getService: jest.fn(),
  };

  const leaseIn = (seconds: number) => ({
    ownerId: 'pod-b',
    expiresAt: new Date(Date.now() + seconds * 1000),
  });

  const lockStub = () => ({
    isActive: true,
    name: 'reactory-client-configuration-startup',
    ownerId: 'pod-a',
    release: jest.fn(() => Promise.resolve()),
  });

  const leanable = (doc: any) => {
    const promise: any = Promise.resolve(doc);
    promise.lean = () => Promise.resolve(doc);
    return promise;
  };

  const setEnv = (attempts: string, delayMs = '1000') => {
    process.env.REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS = attempts;
    process.env.REACTORY_CLIENT_CONFIGURATION_RETRY_DELAY_MS = delayMs;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    context.state = {};
    setEnv('3');
  });

  afterEach(async () => {
    await statics.onShutdown(context);
    jest.useRealTimers();
    delete process.env.REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS;
    delete process.env.REACTORY_CLIENT_CONFIGURATION_RETRY_DELAY_MS;
    jest.restoreAllMocks();
  });

  it('warns with the holder and its lease expiry when the lock is held, and reconciles nothing', async () => {
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue({
      ownerId: 'pod-b',
      expiresAt: new Date('2026-12-30T16:26:04.000Z'),
    });

    const result = await statics.onStartup(context);

    expect(result).toEqual({ clientsLoaded: [], clientsFailed: [], startupDeferred: true });
    expect(context.state.isClientConfigurationMaster).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('held by pod-b until 2026-12-30T16:26:04.000Z')
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Retrying in 1000ms (attempt 1 of 3)')
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBeGreaterThan(0);
  });

  it('reconciles the configured routes when a retry takes the lock over', async () => {
    acuireSpy.mockResolvedValueOnce(null).mockResolvedValueOnce(lockStub());
    inspectSpy.mockResolvedValue(leaseIn(60));

    const client: any = {
      _id: { toString: () => '6a71c9d42fc1308a71db844d' },
      key: 'booktutor',
      name: 'BookTutor',
      components: ['kept-component-id'],
      routes: [route('home', '/'), route('my-courses', '/courses')],
      menus: [],
      markModified: jest.fn(),
      validateSync: jest.fn(() => undefined),
    };
    client.save = jest.fn(() => Promise.resolve(client));

    jest.spyOn(ReactoryClientModel, 'findOne').mockReturnValue(leanable(client) as any);
    jest
      .spyOn(ReactoryClientModel, 'find')
      .mockReturnValue({ lean: () => Promise.resolve([{ _id: '6a71c9d42fc1308a71db844d' }]) } as any);
    jest.spyOn(Menu, 'find').mockReturnValue({ lean: () => Promise.resolve([]) } as any);
    jest.spyOn(Menu, 'deleteMany').mockResolvedValue({ deletedCount: 0 } as any);

    const syncedLine = new Promise<void>((resolve) => {
      (logger.info as jest.Mock).mockImplementation((message: unknown) => {
        if (
          typeof message === 'string' &&
          message.startsWith('Client configuration sync for booktutor')
        ) {
          resolve();
        }
      });
    });

    const deferred = await statics.onStartup(context);
    expect(deferred.startupDeferred).toBe(true);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(1000);
    await syncedLine;

    expect(acuireSpy).toHaveBeenCalledTimes(2);
    expect(context.state.isClientConfigurationMaster).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Starting client configuration startup retry 1 of 3')
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Client configuration sync for booktutor: routes +1'),
      expect.objectContaining({ origin: 'startup' })
    );
    // The configured route reached the document and the document was saved.
    expect(client.routes.map((item: any) => item.key)).toEqual([
      'home',
      'my-courses',
      'course-outline',
    ]);
    expect(client.save).toHaveBeenCalled();
    // A retry reconciles only: the installed component ids are carried forward
    // rather than cleared, and the retry schedules no further attempt.
    expect(client.components).toEqual(['kept-component-id']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops at the attempt limit and names the forced sync when no instance renews the lease', async () => {
    setEnv('1');
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue({
      ownerId: 'pod-b',
      // expired lease: nobody is renewing it, so this is a real problem
      expiresAt: new Date(Date.now() - 60_000),
    });

    await statics.onStartup(context);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(acuireSpy).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('all 1 retries are used up')
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('ReactoryClientSyncConfig(clientKey)')
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not log an error when the lease is still being renewed by a live instance', async () => {
    setEnv('1');
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue(leaseIn(120));

    await statics.onStartup(context);
    await jest.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('The lease is still being renewed')
    );
  });

  it('schedules no retry and logs no error when the retry is disabled', async () => {
    setEnv('0');
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue(leaseIn(60));

    const result = await statics.onStartup(context);

    expect(result.startupDeferred).toBe(true);
    expect(acuireSpy).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('REACTORY_CLIENT_CONFIGURATION_RETRY_ATTEMPTS=0')
    );
  });

  it('keeps counting attempts and logs the later deferrals at debug', async () => {
    setEnv('2');
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue(leaseIn(120));

    await statics.onStartup(context);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(acuireSpy).toHaveBeenCalledTimes(2);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('retry 2 of 2 in 1000ms')
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    // attempts exhausted: the last attempt reports instead of scheduling again
    expect(acuireSpy).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('logs a failed retry instead of leaving an unhandled rejection', async () => {
    setEnv('1');
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue(leaseIn(120));

    const flakyContext: any = { state: {}, getService: jest.fn() };
    await statics.onStartup(flakyContext);
    expect(jest.getTimerCount()).toBe(1);

    // onStartup writes context.state; drop it so the retry rejects before it
    // can report anything. The timer callback must catch that.
    delete flakyContext.state;

    await jest.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Deferred client configuration startup (attempt 1) failed'),
      expect.anything()
    );
  });

  it('cancels a pending retry on shutdown', async () => {
    acuireSpy.mockResolvedValue(null);
    inspectSpy.mockResolvedValue(leaseIn(60));

    await statics.onStartup(context);
    expect(jest.getTimerCount()).toBe(1);

    await statics.onShutdown(context);

    expect(jest.getTimerCount()).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Cancelled the pending client configuration startup retry')
    );
  });

  it('releases the lock before awaiting the per-client shutdown hooks', async () => {
    // The incident: SIGINT, onShutdown ran, yet the lease survived and the next
    // boot skipped the whole client configuration. The lock is now released
    // first, so a stop that is cut short while the hooks run cannot strand it.
    const lock = lockStub();
    acuireSpy.mockResolvedValueOnce(lock).mockResolvedValue(null);

    const { default: coreData } = require('@reactory/server-core/data');
    const config = coreData.clients[0];
    const hook = jest.fn(() => Promise.resolve());
    const previous = {
      components: config.components,
      users: config.users,
      onShutdown: config.onShutdown,
    };
    config.components = [];
    config.users = [];
    config.onShutdown = hook;

    const client: any = {
      _id: { toString: () => '6a71c9d42fc1308a71db844d' },
      key: 'booktutor',
      name: 'BookTutor',
      components: ['kept-component-id'],
      routes: [route('home', '/')],
      menus: [],
      markModified: jest.fn(),
      validateSync: jest.fn(() => undefined),
    };
    client.save = jest.fn(() => Promise.resolve(client));

    jest.spyOn(ReactoryClientModel, 'findOne').mockReturnValue(leanable(client) as any);
    jest
      .spyOn(ReactoryClientModel, 'find')
      .mockReturnValue({ lean: () => Promise.resolve([{ _id: '6a71c9d42fc1308a71db844d' }]) } as any);
    jest.spyOn(Menu, 'find').mockReturnValue({ lean: () => Promise.resolve([]) } as any);
    jest.spyOn(Menu, 'deleteMany').mockResolvedValue({ deletedCount: 0 } as any);

    try {
      await statics.onStartup(context);
      await statics.onShutdown(context);

      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledTimes(1);
      expect(lock.release.mock.invocationCallOrder[0]).toBeLessThan(
        hook.mock.invocationCallOrder[0]
      );

      // A second shutdown finds the lock already released.
      await statics.onShutdown(context);
      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('Client configuration startup lock is not held by this instance; nothing to release')
      );
    } finally {
      config.components = previous.components;
      config.users = previous.users;
      config.onShutdown = previous.onShutdown;
    }
  });
});
