/**
 * Workflow identity hardening: how a YAML step's Reactory context is rebuilt
 * from the identity carried in the instance data.
 *
 * Pins the contract of `createWorkflowContext`:
 *   - no identity → the system context (platform runs);
 *   - an identity → the named user and client, or a WorkflowIdentityError.
 *     Never the system context;
 *   - users are loaded by id, by email only for identities without an id;
 *   - deleted and missing users, and unknown client keys, are refused;
 *   - the rebuilt-context cache is keyed by user id and client key and expires.
 */

const mockContextFactory = jest.fn();

jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: (...args: any[]) => mockContextFactory(...args),
}));

import {
  clearWorkflowContextCache,
  configureYamlFlowRuntime,
  createWorkflowContext,
  DEFAULT_WORKFLOW_CONTEXT_TTL_MS,
  getWorkflowContextTtlMs,
} from '../../execution/YamlFlowRuntime';
import {
  failStepForIdentity,
  isWorkflowIdentityError,
  resetWorkflowIdentityLoaders,
  resolveIdentityOverride,
  setWorkflowIdentityLoaders,
  WorkflowIdentityError,
} from '../../execution/WorkflowIdentity';
import { YamlStepRegistry } from '../../steps/registry/YamlStepRegistry';

const SYSTEM_CONTEXT: any = { id: 'system-context', user: { email: 'system@example.test' } };

const ALICE = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', email: 'alice@example.test', deleted: false };
const BOB_DELETED = { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', email: 'bob@example.test', deleted: true };
const CLIENT = { _id: 'client-1', key: 'tenant-a' };
const OTHER_CLIENT = { _id: 'client-2', key: 'tenant-b' };

let users: any[];
let clients: any[];
const findUserById = jest.fn(async (id: string) => users.find((u) => u._id === id) || null);
const findUserByEmail = jest.fn(async (email: string) => users.find((u) => u.email === email) || null);
const findClientByKey = jest.fn(async (key: string) => clients.find((c) => c.key === key) || null);

async function expectIdentityError(promise: Promise<unknown>, code: string): Promise<WorkflowIdentityError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(isWorkflowIdentityError(caught)).toBe(true);
  expect((caught as WorkflowIdentityError).code).toBe(code);
  return caught as WorkflowIdentityError;
}

describe('createWorkflowContext', () => {
  const originalTtl = process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS;

  beforeEach(() => {
    users = [ALICE, BOB_DELETED];
    clients = [CLIENT, OTHER_CLIENT];
    findUserById.mockClear();
    findUserByEmail.mockClear();
    findClientByKey.mockClear();
    mockContextFactory.mockReset();
    mockContextFactory.mockImplementation(async () => ({ id: `ctx-${mockContextFactory.mock.calls.length}` }));
    setWorkflowIdentityLoaders({ findUserById, findUserByEmail, findClientByKey });
    clearWorkflowContextCache();
    delete process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS;
    configureYamlFlowRuntime({ registry: new YamlStepRegistry(), systemContext: SYSTEM_CONTEXT });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetWorkflowIdentityLoaders();
    if (originalTtl === undefined) delete process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS;
    else process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS = originalTtl;
  });

  describe('without an identity', () => {
    it.each([
      ['undefined', undefined],
      ['an empty object', {}],
      ['empty strings', { userId: '', userEmail: '', partnerKey: '' }],
    ])('uses the system context for %s', async (_label, identity) => {
      await expect(createWorkflowContext(identity as any)).resolves.toBe(SYSTEM_CONTEXT);
      expect(mockContextFactory).not.toHaveBeenCalled();
      expect(findUserById).not.toHaveBeenCalled();
      expect(findUserByEmail).not.toHaveBeenCalled();
    });
  });

  describe('with an identity', () => {
    it('loads the user by id and the client by key', async () => {
      const ctx: any = await createWorkflowContext({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' });

      expect(ctx).not.toBe(SYSTEM_CONTEXT);
      expect(ctx.user).toBe(ALICE);
      expect(ctx.partner).toBe(CLIENT);
      expect(findUserById).toHaveBeenCalledWith(ALICE._id);
      expect(findUserByEmail).not.toHaveBeenCalled();
      expect(mockContextFactory).toHaveBeenCalledTimes(1);
    });

    it('still resolves an old-style identity that carries only an email', async () => {
      const ctx: any = await createWorkflowContext({ userEmail: ALICE.email, partnerKey: 'tenant-a' });

      expect(ctx.user).toBe(ALICE);
      expect(ctx.partner).toBe(CLIENT);
      expect(findUserByEmail).toHaveBeenCalledWith(ALICE.email);
      expect(findUserById).not.toHaveBeenCalled();
    });

    it('builds a client-only context when the identity names no user', async () => {
      const ctx: any = await createWorkflowContext({ partnerKey: 'tenant-a' });

      expect(ctx).not.toBe(SYSTEM_CONTEXT);
      expect(ctx.user).toBeNull();
      expect(ctx.partner).toBe(CLIENT);
    });

    it('leaves the client empty when the identity carries no client key', async () => {
      const ctx: any = await createWorkflowContext({ userId: ALICE._id });

      expect(ctx.user).toBe(ALICE);
      expect(ctx.partner).toBeNull();
      expect(findClientByKey).not.toHaveBeenCalled();
    });

    it('refuses a user id that does not exist, without falling back to the email', async () => {
      // An account deleted and re-created under the same address is a different
      // principal: the email must not resurrect the old one's runs.
      users = [ALICE, { ...ALICE, _id: 'cccccccccccccccccccccccc' }].filter((u) => u._id !== ALICE._id);

      const error = await expectIdentityError(
        createWorkflowContext({ userId: ALICE._id, userEmail: ALICE.email, partnerKey: 'tenant-a' }),
        'USER_NOT_FOUND',
      );

      expect(error.retryable).toBe(false);
      expect(error.message).toContain(ALICE._id);
      expect(error.message).toContain('does not exist');
      expect(findUserByEmail).not.toHaveBeenCalled();
      expect(mockContextFactory).not.toHaveBeenCalled();
    });

    it('refuses an email-only identity whose user does not exist', async () => {
      await expectIdentityError(
        createWorkflowContext({ userEmail: 'nobody@example.test', partnerKey: 'tenant-a' }),
        'USER_NOT_FOUND',
      );
      expect(mockContextFactory).not.toHaveBeenCalled();
    });

    it.each([
      ['by id', { userId: BOB_DELETED._id, partnerKey: 'tenant-a' }],
      ['by email', { userEmail: BOB_DELETED.email, partnerKey: 'tenant-a' }],
    ])('refuses a deleted user found %s', async (_label, identity) => {
      const error = await expectIdentityError(createWorkflowContext(identity), 'USER_DELETED');
      expect(error.message).toContain('is deleted');
      expect(mockContextFactory).not.toHaveBeenCalled();
    });

    it('refuses a client key that does not resolve', async () => {
      const error = await expectIdentityError(
        createWorkflowContext({ userId: ALICE._id, partnerKey: 'no-such-client' }),
        'CLIENT_NOT_FOUND',
      );
      expect(error.message).toContain('no-such-client');
      expect(mockContextFactory).not.toHaveBeenCalled();
    });

    it('reports a lookup that throws as a retryable failure, not as the system context', async () => {
      findUserById.mockRejectedValueOnce(new Error('connection refused'));

      const error = await expectIdentityError(
        createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' }),
        'LOOKUP_FAILED',
      );
      expect(error.retryable).toBe(true);
      expect(error.message).toContain('connection refused');
    });

    it('reports a context factory failure as a retryable failure and does not cache it', async () => {
      mockContextFactory.mockRejectedValueOnce(new Error('factory exploded'));

      await expectIdentityError(
        createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' }),
        'LOOKUP_FAILED',
      );

      const ctx: any = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' });
      expect(ctx.user).toBe(ALICE);
      expect(mockContextFactory).toHaveBeenCalledTimes(2);
    });

    it('does not cache a refusal: a user that appears later resolves', async () => {
      users = [];
      await expectIdentityError(createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' }), 'USER_NOT_FOUND');

      users = [ALICE];
      const ctx: any = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' });
      expect(ctx.user).toBe(ALICE);
    });
  });

  describe('context cache', () => {
    it('reuses a context for the same user id and client key', async () => {
      const first = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' });
      const second = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' });

      expect(second).toBe(first);
      expect(mockContextFactory).toHaveBeenCalledTimes(1);
      expect(findUserById).toHaveBeenCalledTimes(1);
    });

    it('keys by user id, so an email-only identity shares the entry of the same user', async () => {
      const byId = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' });
      const byEmail = await createWorkflowContext({ userEmail: ALICE.email, partnerKey: 'tenant-a' });

      expect(byEmail).toBe(byId);
      expect(mockContextFactory).toHaveBeenCalledTimes(1);
    });

    it('keeps separate contexts per client key', async () => {
      const a: any = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-a' });
      const b: any = await createWorkflowContext({ userId: ALICE._id, partnerKey: 'tenant-b' });

      expect(a).not.toBe(b);
      expect(a.partner).toBe(CLIENT);
      expect(b.partner).toBe(OTHER_CLIENT);
    });

    it('expires an entry after the time-to-live and re-checks the user', async () => {
      let now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const identity = { userId: ALICE._id, partnerKey: 'tenant-a' };

      const first = await createWorkflowContext(identity);

      // Deleted while a run is in flight: still served from the cache within the TTL...
      users = [{ ...ALICE, deleted: true }];
      now += DEFAULT_WORKFLOW_CONTEXT_TTL_MS - 1;
      await expect(createWorkflowContext(identity)).resolves.toBe(first);

      // ...and refused once the entry has expired.
      now += 2;
      await expectIdentityError(createWorkflowContext(identity), 'USER_DELETED');

      // A user that is fine again gets a freshly built context.
      users = [ALICE];
      const rebuilt = await createWorkflowContext(identity);
      expect(rebuilt).not.toBe(first);
      expect(mockContextFactory).toHaveBeenCalledTimes(2);
    });

    it('takes the time-to-live from WORKFLOW_CONTEXT_CACHE_TTL_MS', async () => {
      let now = 5_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS = '1000';
      const identity = { userId: ALICE._id, partnerKey: 'tenant-a' };

      const first = await createWorkflowContext(identity);
      now += 999;
      await expect(createWorkflowContext(identity)).resolves.toBe(first);
      now += 1;
      await expect(createWorkflowContext(identity)).resolves.not.toBe(first);
      expect(mockContextFactory).toHaveBeenCalledTimes(2);
    });

    it('does not cache at all when the time-to-live is 0', async () => {
      process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS = '0';
      const identity = { userId: ALICE._id, partnerKey: 'tenant-a' };

      const first = await createWorkflowContext(identity);
      const second = await createWorkflowContext(identity);

      expect(second).not.toBe(first);
      expect(mockContextFactory).toHaveBeenCalledTimes(2);
    });
  });

  describe('getWorkflowContextTtlMs', () => {
    it.each([
      [undefined, DEFAULT_WORKFLOW_CONTEXT_TTL_MS],
      ['', DEFAULT_WORKFLOW_CONTEXT_TTL_MS],
      ['not-a-number', DEFAULT_WORKFLOW_CONTEXT_TTL_MS],
      ['-5', DEFAULT_WORKFLOW_CONTEXT_TTL_MS],
      ['0', 0],
      ['60000', 60000],
      ['1500.7', 1500],
    ])('reads %p as %p', (raw, expected) => {
      if (raw === undefined) delete process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS;
      else process.env.WORKFLOW_CONTEXT_CACHE_TTL_MS = raw;
      expect(getWorkflowContextTtlMs()).toBe(expected);
    });

    it('defaults to a few minutes', () => {
      expect(DEFAULT_WORKFLOW_CONTEXT_TTL_MS).toBe(5 * 60 * 1000);
    });
  });
});

describe('resolveIdentityOverride', () => {
  beforeEach(() => {
    users = [ALICE, BOB_DELETED];
    findUserById.mockClear();
    findUserByEmail.mockClear();
    setWorkflowIdentityLoaders({ findUserById, findUserByEmail, findClientByKey });
  });

  afterEach(() => resetWorkflowIdentityLoaders());

  it('passes through an absent override', async () => {
    await expect(resolveIdentityOverride(undefined)).resolves.toBeUndefined();
  });

  it('passes through an override that names no user', async () => {
    await expect(resolveIdentityOverride({ partnerKey: 'tenant-a' })).resolves.toEqual({ partnerKey: 'tenant-a' });
    expect(findUserByEmail).not.toHaveBeenCalled();
  });

  it('resolves an email override to the user id once', async () => {
    await expect(resolveIdentityOverride({ userEmail: ALICE.email, partnerKey: 'tenant-a' })).resolves.toEqual({
      userId: ALICE._id,
      userEmail: ALICE.email,
      partnerKey: 'tenant-a',
    });
    expect(findUserByEmail).toHaveBeenCalledTimes(1);
  });

  it('refuses an override whose email names no user', async () => {
    await expectIdentityError(resolveIdentityOverride({ userEmail: 'nobody@example.test' }), 'USER_NOT_FOUND');
  });

  it('refuses an override whose user is deleted', async () => {
    await expectIdentityError(resolveIdentityOverride({ userEmail: BOB_DELETED.email }), 'USER_DELETED');
  });
});

describe('failStepForIdentity', () => {
  const step = { id: 'notify', type: 'log' };

  function makeInstance() {
    return { id: 'instance-1', status: 0, completeTime: null as Date | null, data: { inputs: {} } as any };
  }

  it('terminates the instance and records why for a definitive refusal', () => {
    const instance = makeInstance();
    const logger = { error: jest.fn() };
    const now = new Date('2026-12-03T10:00:00.000Z');
    const refusal = new WorkflowIdentityError('USER_DELETED', 'Workflow identity cannot be resolved: user u1 is deleted');

    const thrown = failStepForIdentity({ instance, data: instance.data, step, error: refusal, logger, now });

    expect(thrown).toBe(refusal);
    expect(instance.status).toBe(3);
    expect(instance.completeTime).toBe(now);
    expect(instance.data.__reactory.termination).toEqual({
      code: 'cancelled',
      message: 'Step "notify" (log) cannot run: Workflow identity cannot be resolved: user u1 is deleted',
      time: now.toISOString(),
      source: 'step',
    });
    expect(instance.data.__errors).toEqual([{ stepId: 'notify', message: refusal.message }]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('The workflow run is terminated'),
      { code: 'USER_DELETED', retryable: false },
    );
  });

  it('leaves the status alone for a retryable lookup failure', () => {
    const instance = makeInstance();
    const logger = { error: jest.fn() };
    const failure = new WorkflowIdentityError('LOOKUP_FAILED', 'Workflow identity lookup failed for user u1: timeout');

    failStepForIdentity({ instance, data: instance.data, step, error: failure, logger });

    expect(instance.status).toBe(0);
    expect(instance.completeTime).toBeNull();
    expect(instance.data.__reactory).toBeUndefined();
    expect(instance.data.__errors).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('The engine may retry the step'),
      { code: 'LOOKUP_FAILED', retryable: true },
    );
  });

  it('treats an unexpected error as retryable', () => {
    const instance = makeInstance();
    failStepForIdentity({ instance, data: instance.data, step, error: new Error('boom'), logger: { error: jest.fn() } });
    expect(instance.status).toBe(0);
  });
});
