/**
 * WP-11: the keychain service against the in-memory model, plus what needs no
 * database: the capability guard, a real `service_invoke` step, the service
 * registration and the GraphQL surface.
 *
 * The shared scenarios live in `support/keychainScenarios.ts`; the same
 * scenarios run against a real MongoDB in `UserKeychainService.mongo.test.ts`.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { Kind, parse, print } from 'graphql';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import UserSecret from '../../../models/UserSecret';
import ReactorUserSecret from '../../../models/ReactorUserSecret';
import { ServiceInvokeStep } from '../../../workflow/YamlFlow/steps/core/ServiceInvokeStep';
import UserKeychainResolver from '../../../resolvers/User/UserKeychainResolver';
import UserKeychainService from '../UserKeychainService';
import { issueUserKeychainCapability, isUserKeychainCapability } from '../capability';
import { USER_KEYCHAIN_SERVICE_ID, UserKeychainError } from '../errors';
import { createInMemoryUserSecretModel } from './support/inMemoryUserSecretModel';
import { describeUserKeychain } from './support/keychainScenarios';

// `getHarness` runs before every test, so each test gets an empty model.
describeUserKeychain('UserKeychainService (in-memory model)', () => {
  const model = createInMemoryUserSecretModel();
  return {
    model,
    reset: async () => undefined,
    documents: async () => model.all(),
    edit: async (id, fields) => model.edit(id, fields),
  };
});

const hex = () => new mongoose.Types.ObjectId().toHexString();

const contextFor = (userId: string, clientId: string, getService: (id: string) => unknown = () => null) =>
  ({
    user: { _id: new mongoose.Types.ObjectId(userId) },
    partner: { _id: new mongoose.Types.ObjectId(clientId), key: 'test-client' },
    hasRole: (role: string) => role === 'USER',
    log: jest.fn(),
    getService: jest.fn(getService),
  }) as any;

const setup = () => {
  const model = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };
  const userId = hex();
  const clientId = hex();
  const service = new UserKeychainService(
    { model: model as any, keyring, auditService: audit },
    contextFor(userId, clientId),
  );
  return { model, keyring, audit, userId, clientId, service };
};

describe('keychain capability', () => {
  it('recognises only objects it issued', () => {
    const capability = issueUserKeychainCapability('test.holder');
    expect(isUserKeychainCapability(capability)).toBe(true);
    expect(Object.isFrozen(capability)).toBe(true);
    expect(isUserKeychainCapability({ holder: 'test.holder' })).toBe(false);
    expect(isUserKeychainCapability({ ...capability })).toBe(false);
    expect(isUserKeychainCapability(JSON.parse(JSON.stringify(capability)))).toBe(false);
    expect(isUserKeychainCapability(null)).toBe(false);
    expect(isUserKeychainCapability('test.holder')).toBe(false);
  });

  it('requires a holder name', () => {
    expect(() => issueUserKeychainCapability('')).toThrow(TypeError);
    expect(() => issueUserKeychainCapability('has space')).toThrow(TypeError);
    expect(() => issueUserKeychainCapability(undefined as any)).toThrow(TypeError);
  });
});

describe('resolve through a workflow service_invoke step', () => {
  it('fails, and the step result carries no value', async () => {
    const { service, userId, clientId } = setup();
    await service.set('DEPLOY_TOKEN', 'value-from-the-keychain');

    // The step as a YAML definition would configure it. YAML can only produce
    // plain data, so the closest it can get to a capability is a look-alike.
    const step = new ServiceInvokeStep('read_secret', {
      service: USER_KEYCHAIN_SERVICE_ID,
      method: 'resolve',
      params: {
        capability: { holder: 'core.workflow-secrets' },
        owner: { userId, clientId },
        name: 'DEPLOY_TOKEN',
        purpose: { reason: 'step' },
      },
    });
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const getService = jest.fn(() => service);
    const result = await step.execute({
      reactoryContext: { getService },
      logger,
      variables: {},
      inputs: {},
      outputs: {},
      env: {},
      workflow: { id: 'test.flow@1.0.0', instanceId: 'i-1' },
      step: { id: 'read_secret' },
    } as any);

    expect(getService).toHaveBeenCalledWith(USER_KEYCHAIN_SERVICE_ID);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Secrets can only be resolved by server code that holds a keychain capability.');
    expect(JSON.stringify(result)).not.toContain('value-from-the-keychain');
  });
});

describe('UserKeychainService', () => {
  it('is registered with the core services as core.UserKeychainService@1.0.0', () => {
    const definition = (UserKeychainService as any).reactory;
    expect(definition).toMatchObject({
      id: 'core.UserKeychainService@1.0.0',
      nameSpace: 'core',
      name: 'UserKeychainService',
      version: '1.0.0',
      lifeCycle: 'instance',
      dependencies: [{ id: 'core.ReactoryAuditService@1.0.0', alias: 'auditService' }],
    });
    // The services index imports every core service (and modules a worktree
    // lacks), so read its source instead of importing it.
    const index = fs.readFileSync(path.resolve(__dirname, '../../index.ts'), 'utf8');
    expect(index).toContain("import UserKeychainService from './Keychain/UserKeychainService';");
    expect(index).toMatch(/const services = \[[\s\S]*\n  UserKeychainService,\n[\s\S]*\]/);
  });

  it('uses the UserSecret model on reactory_user_keychain_secrets by default', () => {
    const service = new UserKeychainService({}, contextFor(hex(), hex()));
    expect((service as any).model).toBe(UserSecret);
    expect(UserSecret.collection.collectionName).toBe('reactory_user_keychain_secrets');
    // The keychain and the secret wallet are separate stores: each keeps its
    // own collection, so neither one's unique index applies to the other's records.
    expect(UserSecret.collection.collectionName).not.toBe(ReactorUserSecret.collection.collectionName);
    const indexes = UserSecret.schema.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        [{ userId: 1, clientId: 1, name: 1 }, expect.objectContaining({ unique: true })],
        [{ kid: 1 }, expect.anything()],
      ]),
    );
  });

  it('drops the crypto fields when a model document is serialised', () => {
    const document = new UserSecret({
      userId: new mongoose.Types.ObjectId(),
      clientId: new mongoose.Types.ObjectId(),
      name: 'X',
      ciphertext: 'v1:a:b:c',
      kid: 'k1',
      salt: 's',
    });
    expect(document.toJSON()).not.toHaveProperty('ciphertext');
    expect(document.toObject()).not.toHaveProperty('salt');
    expect(document.toObject()).toHaveProperty('kid', 'k1');
  });

  it('takes the audit service from the service manager dependency, unless one was injected', async () => {
    const model = createInMemoryUserSecretModel();
    const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
    const injected = { logAuditEvent: jest.fn(async () => undefined) };
    const wired = new UserKeychainService({ model: model as any, keyring }, contextFor(hex(), hex()));
    wired.setAuditService(injected);
    await wired.set('A', 'value-a');
    expect(injected.logAuditEvent).toHaveBeenCalledTimes(1);

    const fromContext = { logAuditEvent: jest.fn(async () => undefined) };
    const lazy = new UserKeychainService(
      { model: model as any, keyring },
      contextFor(hex(), hex(), (id) => (id === 'core.ReactoryAuditService@1.0.0' ? fromContext : null)),
    );
    await lazy.set('B', 'value-b');
    expect(fromContext.logAuditEvent).toHaveBeenCalledTimes(1);
  });

  it('refuses to resolve when no audit service is available', async () => {
    const { model, keyring, userId, clientId } = setup();
    const capability = issueUserKeychainCapability('test.no-audit');
    const writer = new UserKeychainService({ model: model as any, keyring, auditService: { logAuditEvent: async () => undefined } }, contextFor(userId, clientId));
    await writer.set('T', 'value-t');
    const noAudit = new UserKeychainService({ model: model as any, keyring }, contextFor(userId, clientId));
    await expect(
      noAudit.resolve(capability, { owner: { userId, clientId }, name: 'T', purpose: { reason: 'test' } }),
    ).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  });

  it('reports a misconfigured keyring without its details', async () => {
    const { model, userId, clientId, audit } = setup();
    const service = new UserKeychainService(
      { model: model as any, keyring: () => parseSecretKeys('k1:short'), auditService: audit },
      contextFor(userId, clientId),
    );
    await expect(service.set('T', 'value')).rejects.toMatchObject({
      code: 'KEYRING_INVALID',
      message:
        'Secrets cannot be stored: the encryption key configuration on this server is invalid. An administrator must correct REACTORY_SECRET_KEYS.',
    });
  });

  it('never logs a value', async () => {
    const { model, keyring, audit, userId, clientId } = setup();
    const context = contextFor(userId, clientId);
    const service = new UserKeychainService({ model: model as any, keyring, auditService: audit }, context);
    const capability = issueUserKeychainCapability('test.logging');
    await service.set('T', 'value-never-logged');
    await service.resolve(capability, { owner: { userId, clientId }, name: 'T', purpose: { reason: 'test' } });
    await service.resolve({} as any, { owner: { userId, clientId }, name: 'T', purpose: { reason: 'test' } }).catch(() => undefined);
    await service.remove('T');
    expect(context.log).toHaveBeenCalled();
    expect(JSON.stringify(context.log.mock.calls)).not.toContain('value-never-logged');
  });
});

describe('keychain GraphQL', () => {
  const sdl = fs.readFileSync(path.resolve(__dirname, '../../../graph/types/User/Keychain.graphql'), 'utf8');
  const document = parse(sdl);

  const fieldsOf = (typeName: string) =>
    document.definitions
      .filter((definition: any) => definition.name?.value === typeName)
      .flatMap((definition: any) => definition.fields || []);

  it('exposes metadata only: no value, ciphertext, salt or key id', () => {
    expect(fieldsOf('UserSecret').map((field: any) => field.name.value)).toEqual([
      'name',
      'description',
      'createdAt',
      'updatedAt',
      'lastUsedAt',
    ]);
    expect(fieldsOf('UserSecretInput').map((field: any) => field.name.value)).toEqual(['name', 'value', 'description']);
  });

  it('has one query and two mutations, each behind @auth, and nothing that resolves a value', () => {
    const operations = ['Query', 'Mutation'].flatMap((type) =>
      fieldsOf(type).map((field: any) => ({
        name: `${type}.${field.name.value}`,
        type: print(field.type),
        auth: (field.directives || []).find((directive: any) => directive.name.value === 'auth'),
      })),
    );
    expect(operations.map(({ name, type }) => `${name}: ${type}`)).toEqual([
      'Query.userSecrets: [UserSecret!]!',
      'Mutation.setUserSecret: UserSecret!',
      'Mutation.deleteUserSecret: Boolean!',
    ]);
    operations.forEach(({ auth }) => {
      expect(auth).toBeDefined();
      const roles = auth.arguments.find((argument: any) => argument.name.value === 'roles');
      expect(roles.value.kind).toBe(Kind.LIST);
      expect(roles.value.values.map((value: any) => value.value)).toEqual(['USER']);
    });
  });

  it('maps the operations to the caller-scoped service methods only', () => {
    const { resolver } = (UserKeychainResolver as any).prototype;
    expect(Object.keys(resolver.Query)).toEqual(['userSecrets']);
    expect(Object.keys(resolver.Mutation)).toEqual(['setUserSecret', 'deleteUserSecret']);
  });

  it('sets, lists and deletes through the resolvers without returning the value', async () => {
    const { service, userId, clientId } = setup();
    const context = { ...contextFor(userId, clientId, () => service) };
    const instance = new UserKeychainResolver() as any;

    const saved = await instance.setUserSecret(null, { input: { name: 'TOKEN', value: 'value-gql', description: 'd' } }, context);
    expect(saved).toMatchObject({ name: 'TOKEN', description: 'd' });
    // An absent description keeps it; an explicit null clears it.
    expect(await instance.setUserSecret(null, { input: { name: 'TOKEN', value: 'value-gql-2' } }, context)).toMatchObject({ description: 'd' });
    expect(await instance.setUserSecret(null, { input: { name: 'TOKEN', value: 'value-gql-3', description: null } }, context)).toMatchObject({ description: null });

    const listed = await instance.userSecrets(null, {}, context);
    expect(listed.map((entry: any) => entry.name)).toEqual(['TOKEN']);
    expect(JSON.stringify([saved, listed])).not.toContain('value-gql');
    expect(await instance.deleteUserSecret(null, { name: 'TOKEN' }, context)).toBe(true);
    expect(context.getService).toHaveBeenCalledWith(USER_KEYCHAIN_SERVICE_ID);
  });

  it('passes keychain errors through and replaces any other error', async () => {
    const instance = new UserKeychainResolver() as any;
    const failing = {
      set: jest.fn(async () => {
        throw new Error('driver error mentioning value-should-not-leak');
      }),
      list: jest.fn(async () => {
        throw new UserKeychainError('NO_CLIENT', 'The keychain needs a current client application.');
      }),
    };
    const context = contextFor(hex(), hex(), () => failing);

    const failure = instance.setUserSecret(null, { input: { name: 'T', value: 'value-should-not-leak' } }, context);
    await expect(failure).rejects.toBeInstanceOf(UserKeychainError);
    await expect(failure).rejects.toMatchObject({ code: 'INTERNAL', message: 'The keychain could not complete setUserSecret.' });
    expect(JSON.stringify(context.log.mock.calls)).not.toContain('value-should-not-leak');

    await expect(instance.userSecrets(null, {}, context)).rejects.toMatchObject({ code: 'NO_CLIENT' });
  });

  it('refuses a caller without the USER role', async () => {
    const instance = new UserKeychainResolver() as any;
    const context = { ...contextFor(hex(), hex()), hasRole: () => false };
    // @roles throws synchronously, before the async resolver runs.
    const call = async () => instance.userSecrets(null, {}, context);
    await expect(call()).rejects.toMatchObject({
      message: expect.stringMatching(/does not have permissions to execute userSecrets/),
    });
    expect(context.getService).not.toHaveBeenCalled();
  });
});
