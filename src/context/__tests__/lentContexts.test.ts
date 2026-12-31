/**
 * The registry of contexts lent to approved workflow steps (WP-37), and the
 * routes a real `ReactoryContext` offers to derive or copy a context: the
 * keychain refuses every one of them when it started from a lent context.
 */
const mockServiceFactory: { build: (id: string, context: any) => unknown } = { build: () => null };

jest.mock('@reactory/server-core/services/ServiceManager', () => ({
  __esModule: true,
  default: {
    getInstance: () => ({
      getServices: () => [],
      listServices: () => [],
      getService: (id: string, _props: unknown, context: any) => mockServiceFactory.build(id, context),
    }),
  },
}));
jest.mock('@reactory/server-core/ioc', () => ({ ReactoryContainer: {} }));
jest.mock('@reactory/server-core/modules', () => ({ enabled: [] }));
jest.mock('@reactory/server-modules/reactory-telemetry/ReactoryTelemetry', () => ({
  __esModule: true,
  ReactoryTelemetry: jest.fn(),
}), { virtual: true });
jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import crypto from 'crypto';
import mongoose from 'mongoose';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import UserKeychainService, { AUDIT_SERVICE_ID } from '@reactory/server-modules/reactory-core/services/Keychain/UserKeychainService';
import { USER_KEYCHAIN_SERVICE_ID } from '@reactory/server-modules/reactory-core/services/Keychain/errors';
import { createInMemoryUserSecretModel } from '@reactory/server-modules/reactory-core/services/Keychain/__tests__/support/inMemoryUserSecretModel';
import UserModel from '@reactory/server-modules/reactory-core/models/User';
import UserSecret from '@reactory/server-modules/reactory-core/models/UserSecret';
import getContext, { ReactoryContext } from '../ReactoryContextProvider';
import { ILentContext, lendContext, lentContextOf } from '../lentContexts';

const hex = () => new mongoose.Types.ObjectId().toHexString();

const record = (overrides: Partial<ILentContext> = {}): ILentContext => ({
  approverId: hex(),
  clientId: hex(),
  clientKey: 'test-client',
  requestId: 'request-1',
  instanceId: 'instance-1',
  executionId: 'pointer-1',
  stepId: 'probe',
  stepType: 'module_step',
  ...overrides,
});

describe('lentContexts', () => {
  it('answers for a lent context and for anything holding its user reference, and for nothing else', () => {
    const user = { _id: hex() };
    const context: { user: any; partner: unknown } = { user, partner: { _id: hex() } };
    const lent = record();
    expect(lentContextOf(context)).toBeNull();
    lendContext(context, lent);
    expect(lentContextOf(context)).toEqual(lent);
    // The context now holds its own reference to the same document.
    expect(context.user).not.toBe(user);
    expect(context.user._id).toBe(user._id);
    expect(lentContextOf({ user: context.user })).toEqual(lent);
    // The document itself, and copies of it, are not marked: other contexts of
    // the same person, even ones sharing the document, are unaffected.
    expect(lentContextOf({ user })).toBeNull();
    expect(lentContextOf({ user: { ...context.user } })).toBeNull();
    expect(lentContextOf({ user: { _id: user._id } })).toBeNull();
    expect(lentContextOf(null)).toBeNull();
    expect(lentContextOf(undefined)).toBeNull();
    expect(lentContextOf('context')).toBeNull();
  });

  it('leaves no trace on the context: nothing to copy, serialise or delete', () => {
    const context: Record<string, unknown> = { user: { _id: hex() }, partner: null };
    const keysBefore = Reflect.ownKeys(context);
    const jsonBefore = JSON.stringify(context);
    lendContext(context, record());
    expect(Reflect.ownKeys(context)).toEqual(keysBefore);
    expect(Reflect.ownKeys(context.user as object)).toEqual(['_id']);
    expect(Object.keys(context.user as object)).toEqual(['_id']);
    expect(JSON.stringify(context)).toBe(jsonBefore);
    // A structured copy is a new object with a new user: not lent.
    expect(lentContextOf(JSON.parse(JSON.stringify(context)))).toBeNull();
    for (const key of Reflect.ownKeys(context)) delete context[key as string];
    expect(lentContextOf(context)).not.toBeNull();
  });

  it('keeps the first record and returns it frozen', () => {
    const context = { user: { _id: hex() } };
    const first = record({ requestId: 'first' });
    lendContext(context, first);
    const reference = context.user;
    lendContext(context, record({ requestId: 'second' }));
    expect(context.user).toBe(reference);
    const found = lentContextOf(context)!;
    expect(found.requestId).toBe('first');
    expect(Object.isFrozen(found)).toBe(true);
    expect(() => {
      (found as any).requestId = 'changed';
    }).toThrow();
  });

  it('exports no way to remove an entry', () => {
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
    expect(Object.keys(require('../lentContexts')).sort()).toEqual(['lendContext', 'lentContextOf']);
  });

  it('the user reference behaves as the Mongoose document it refers to', () => {
    const document = new UserSecret({ userId: hex(), clientId: hex(), name: 'TOKEN', description: 'kept', kid: 'k1' });
    const context: { user: any } = { user: document };
    lendContext(context, record());
    expect(context.user).not.toBe(document);
    expect(context.user).toBeInstanceOf(UserSecret);
    expect(String(context.user._id)).toBe(String(document._id));
    expect(context.user.name).toBe('TOKEN');
    expect(context.user.toObject()).toEqual(document.toObject());
    expect(JSON.stringify(context.user)).toBe(JSON.stringify(document));
    context.user.description = 'changed through the reference';
    expect(document.description).toBe('changed through the reference');
  });

  it('a lent user\'s roles read the same through the reference', () => {
    const clientId = hex();
    const document = new UserModel({
      email: 'approver@example.test', firstName: 'A', lastName: 'B',
      memberships: [{ clientId, roles: ['USER', 'WORKFLOW_ADMIN'], enabled: true }],
    });
    const context: { user: any } = { user: document };
    lendContext(context, record());
    expect(context.user.hasRole(clientId, 'WORKFLOW_ADMIN')).toBe(true);
    expect(context.user.hasRole(clientId, 'ADMIN')).toBe(false);
    expect(context.user.hasRole(hex(), 'WORKFLOW_ADMIN')).toBe(false);
  });

  it('refuses to lend something that is not an object', () => {
    expect(() => lendContext(null as any, record())).toThrow(TypeError);
  });
});

describe('a real ReactoryContext lent to an approved step, and what can be derived from it', () => {
  const model = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const audit = { logAuditEvent: jest.fn(async () => undefined) };
  const approverId = hex();
  const clientId = hex();

  beforeAll(() => {
    mockServiceFactory.build = (id, context) => {
      if (id === USER_KEYCHAIN_SERVICE_ID) return new UserKeychainService({ model: model as any, keyring }, context);
      if (id === AUDIT_SERVICE_ID) return audit;
      return null;
    };
  });

  /** As `createWorkflowContext` builds one: a new context, then its own user document and client. */
  const build = async (): Promise<ReactoryContext> => {
    const context = (await getContext(null, {})) as unknown as ReactoryContext;
    context.user = { _id: new mongoose.Types.ObjectId(approverId), email: 'approver@example.test' } as any;
    context.partner = {
      _id: new mongoose.Types.ObjectId(clientId),
      key: 'test-client',
      getSetting: (): { data: string | null } => ({ data: null }),
    } as any;
    return context;
  };
  const keychainOf = (context: any): UserKeychainService => context.getService(USER_KEYCHAIN_SERVICE_ID);
  const expectRefused = async (promise: Promise<unknown>) => {
    await expect(promise).rejects.toMatchObject({ code: 'APPROVED_STEP' });
  };

  let lent: ReactoryContext;
  beforeEach(async () => {
    lent = await build();
    lendContext(lent, record({ approverId, clientId }));
  });

  it('getService on the lent context', async () => {
    await expectRefused(keychainOf(lent).list());
  });

  it('a new ReactoryContext built from it, and the context factory given it', async () => {
    await expectRefused(keychainOf(new ReactoryContext(null, lent as any)).list());
    await expectRefused(keychainOf(await getContext(null, lent as any)).set('PLANTED', 'planted-value'));
  });

  it('extend() of the lent context', async () => {
    await expectRefused(keychainOf(await lent.extend()).list());
  });

  it('runAs on the lent context, with another user document', async () => {
    const other = { _id: new mongoose.Types.ObjectId(approverId) } as any;
    await expectRefused(lent.runAs(other, Promise.resolve().then(() => keychainOf(lent).list())));
  });

  it('a spread copy and Object.create', async () => {
    await expectRefused(keychainOf({ ...lent }).list());
    await expectRefused(keychainOf(Object.create(lent)).remove('MINE'));
  });

  it('a context of the same person built the same way, not lent, still works', async () => {
    const own = await build();
    expect(await keychainOf(own).list()).toEqual([]);
    await keychainOf(own).set('OWN', 'own-secret-value');
    expect((await keychainOf(own).list()).map((entry) => entry.name)).toEqual(['OWN']);
    await expectRefused(keychainOf(lent).list());
  });
});
