/**
 * Start-up of the services registered by the enabled modules.
 *
 * Covers two defects: `startServices` created services without the logger that
 * `ServiceManager` hands out, so an `onStartup` that used `this.logger` threw;
 * and the first service that failed kept every later service from starting.
 */
jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('@reactory/server-core/modules', () => ({
  __esModule: true,
  default: { enabled: [{ name: 'test-module', services: [] }] },
}));

import logger from '@reactory/server-core/logging';
import ServiceManager from '../ServiceManager';
import {
  getService,
  serviceRegister,
  services,
  startServices,
  STARTUP_WAIT_AFTER_FAILURE_MS,
} from '../index';

const createContext = (): any => ({
  log: jest.fn(),
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  state: {},
  telemetry: {},
});

const define = (name: string, create: () => any): any => ({
  id: `test.${name}@1.0.0`,
  nameSpace: 'test',
  name,
  version: '1.0.0',
  serviceType: 'data',
  dependencies: [],
  service: create,
});

const register = (...definitions: any[]): void => {
  definitions.forEach((definition) => {
    services.push(definition);
    serviceRegister[definition.id] = definition;
  });
};

describe('startServices', () => {
  let context: any;

  beforeEach(() => {
    jest.clearAllMocks();
    services.length = 0;
    Object.keys(serviceRegister).forEach((id) => delete serviceRegister[id]);
    context = createContext();
  });

  it('starts a service that logs through this.logger in onStartup', async () => {
    const started = jest.fn();
    register(
      define('LoggingService', () => ({
        async onStartup() {
          this.logger.debug('starting');
          this.logger.info('started');
          started();
        },
      })),
    );

    await expect(startServices({}, context)).resolves.toBe(true);

    expect(started).toHaveBeenCalledTimes(1);
    expect(context.debug).toHaveBeenCalledWith(' starting', null, 'test.LoggingService@1.0.0');
    expect(context.info).toHaveBeenCalledWith('started', null, 'test.LoggingService@1.0.0');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('gives the dependencies of a service a logger too', async () => {
    const dependency = define('Dependency', () => ({
      greet() {
        this.logger.info('hello');
      },
    }));
    const dependent = define('Dependent', () => ({
      async onStartup() {
        this.Dependency.greet();
      },
    }));
    dependent.dependencies = [dependency.id];
    register(dependency, dependent);

    await expect(startServices({}, context)).resolves.toBe(true);

    expect(context.info).toHaveBeenCalledWith('hello', null, 'test.Dependency@1.0.0');
  });

  it('keeps the logger a service set itself', () => {
    const own = { debug: jest.fn() };
    register(define('OwnLoggerService', () => ({ logger: own })));

    expect(getService('test.OwnLoggerService@1.0.0', {}, context).logger).toBe(own);
  });

  it('gives a service the same logger as the ServiceManager does', () => {
    const definition = define('SharedService', () => ({}));
    register(definition);
    const manager = ServiceManager.getInstance(context);
    (manager as any).serviceRegister[definition.id] = definition;

    const record = (svc: any) => {
      jest.clearAllMocks();
      const error = new Error('failed');
      svc.logger.log('log', { a: 1 }, 'warning');
      svc.logger.debug('debug');
      svc.logger.info('info');
      svc.logger.warn('warn');
      svc.logger.error('error', error, { b: 2 });
      return ['log', 'debug', 'info', 'warn', 'error'].map(
        (level) => context[level].mock.calls.slice(),
      );
    };

    const fromStartup = record(getService(definition.id, {}, context));
    const fromManager = record(manager.getService(definition.id, {}, context));

    expect(fromStartup).toEqual(fromManager);
    expect(fromStartup.every((calls) => calls.length === 1)).toBe(true);
  });

  it('starts the services after one whose onStartup throws, and returns false', async () => {
    const order: string[] = [];
    const starts = (name: string) =>
      define(name, () => ({ onStartup: async () => { order.push(name); } }));
    const failure = new Error('no connection');
    register(
      starts('First'),
      define('Failing', () => ({ onStartup: async () => { throw failure; } })),
      starts('Second'),
      starts('Third'),
    );

    await expect(startServices({}, context)).resolves.toBe(false);

    expect(order).toEqual(['First', 'Second', 'Third']);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('starting service test.Failing@1.0.0'),
      failure,
    );
    expect(logger.error).toHaveBeenCalledWith(
      '1 of 4 services failed to start: test.Failing@1.0.0',
    );
  });

  it('starts the services after one that cannot be created, and returns false', async () => {
    const started = jest.fn();
    register(
      define('Broken', () => { throw new Error('bad constructor'); }),
      define('Later', () => ({ onStartup: async () => { started(); } })),
    );

    await expect(startServices({}, context)).resolves.toBe(false);

    expect(started).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      '1 of 2 services failed to start: test.Broken@1.0.0',
    );
  });

  describe('when a service never finishes starting', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const failing = () =>
      define('Failing', () => ({ onStartup: async () => { throw new Error('no connection'); } }));

    it('moves on after a while when an earlier service failed', async () => {
      const started = jest.fn();
      let fail: (error: Error) => void;
      register(
        failing(),
        define('Waiting', () => ({
          onStartup: () => new Promise<void>((_, reject) => { fail = reject; }),
        })),
        define('Later', () => ({ onStartup: async () => { started(); } })),
      );

      const result = startServices({}, context);
      await jest.advanceTimersByTimeAsync(STARTUP_WAIT_AFTER_FAILURE_MS - 1);
      expect(started).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);

      await expect(result).resolves.toBe(false);
      expect(started).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        '2 of 3 services failed to start: test.Failing@1.0.0, test.Waiting@1.0.0',
      );

      // the outcome of the abandoned start is still reported
      const late = new Error('gave up');
      fail(late);
      await jest.advanceTimersByTimeAsync(0);
      expect(logger.error).toHaveBeenCalledWith(
        'Service test.Waiting@1.0.0 failed after the wait for it ended',
        late,
      );
    });

    it('waits without a limit when no service failed', async () => {
      const started = jest.fn();
      let finish: () => void;
      register(
        define('Slow', () => ({
          onStartup: () => new Promise<void>((resolve) => { finish = resolve; }),
        })),
        define('Later', () => ({ onStartup: async () => { started(); } })),
      );

      const result = startServices({}, context);
      await jest.advanceTimersByTimeAsync(STARTUP_WAIT_AFTER_FAILURE_MS * 10);
      expect(started).not.toHaveBeenCalled();

      finish();
      await expect(result).resolves.toBe(true);
      expect(started).toHaveBeenCalledTimes(1);
    });
  });
});
