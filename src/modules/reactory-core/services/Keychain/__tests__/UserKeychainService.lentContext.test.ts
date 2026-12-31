/**
 * The keychain refuses a context the server lent to an approved workflow step
 * (WP-37, `context/lentContexts.ts`): list, set, remove and resolve, from the
 * context itself, from contexts derived or copied from it, and through an
 * instance built with it. Nothing is read or changed; each refusal is audited.
 * The same person's own contexts are unaffected.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { parseSecretKeys } from '@reactory/server-core/security/secretCrypto';
import { ILentContext, lendContext } from '@reactory/server-core/context/lentContexts';
import UserKeychainService, { AUDIT_SERVICE_ID, USER_SECRET_AUDIT_ACTIONS } from '../UserKeychainService';
import { issueUserKeychainCapability } from '../capability';
import { UserKeychainError } from '../errors';
import { createInMemoryUserSecretModel } from './support/inMemoryUserSecretModel';

const hex = () => new mongoose.Types.ObjectId().toHexString();
const CAPABILITY = issueUserKeychainCapability('test.lent-context');

const approverId = hex();
const clientId = hex();

/** A context as the server builds one: its own, freshly loaded user document. */
const contextFor = (userId: string, audit: unknown) => {
  const context: any = {
    user: { _id: new mongoose.Types.ObjectId(userId), email: 'approver@example.test' },
    partner: { _id: new mongoose.Types.ObjectId(clientId), key: 'test-client' },
    log: jest.fn(),
  };
  context.getService = jest.fn((id: string) => (id === AUDIT_SERVICE_ID ? audit : null));
  return context;
};

const RECORD: ILentContext = {
  approverId,
  clientId,
  clientKey: 'test-client',
  requestId: 'request-1',
  instanceId: 'instance-1',
  executionId: 'pointer-1',
  stepId: 'probe',
  stepType: 'module_step',
};

const setup = async () => {
  const model = createInMemoryUserSecretModel();
  const keyring = parseSecretKeys(`k1:${crypto.randomBytes(24).toString('base64')}`);
  const audit = { logAuditEvent: jest.fn(async (params: unknown) => params) };
  const props = { model: model as any, keyring };

  // The approver's own keychain, written from their own context.
  const own = new UserKeychainService(props, contextFor(approverId, audit));
  await own.set('MINE', 'approver-own-value', 'kept');
  audit.logAuditEvent.mockClear();

  const lent = contextFor(approverId, audit);
  lendContext(lent, RECORD);
  const snapshot = () => JSON.stringify(model.all());
  const resolveOwn = () =>
    new UserKeychainService(props, contextFor(approverId, audit)).resolve(CAPABILITY, {
      owner: { userId: approverId, clientId },
      name: 'MINE',
      purpose: { reason: 'test check' },
    });
  return { model, keyring, audit, props, lent, snapshot, resolveOwn };
};

const expectRefused = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );
  expect(error).toBeInstanceOf(UserKeychainError);
  expect(error).toMatchObject({ code: 'APPROVED_STEP' });
};

describe('the keychain and a context lent to an approved workflow step', () => {
  it('refuses list, set, remove and resolve; nothing is read or changed', async () => {
    const { model, props, lent, snapshot, resolveOwn } = await setup();
    const before = snapshot();
    const spies = ['find', 'findOne', 'create', 'findOneAndUpdate', 'findOneAndDelete', 'updateOne'].map((method) =>
      jest.spyOn(model as any, method),
    );
    const service = new UserKeychainService(props, lent);

    await expectRefused(service.list());
    await expectRefused(service.set('PLANTED', 'planted-value'));
    await expectRefused(service.remove('MINE'));
    await expectRefused(
      service.resolve(CAPABILITY, { owner: { userId: approverId, clientId }, name: 'MINE', purpose: { reason: 'step' } }),
    );

    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
    spies.forEach((spy) => spy.mockRestore());
    expect(snapshot()).toBe(before);
    expect(await resolveOwn()).toBe('approver-own-value');
  });

  it('audits each refusal with the approver, the run and the step', async () => {
    const { audit, props, lent } = await setup();
    const service = new UserKeychainService(props, lent);
    await expectRefused(service.list());
    await expectRefused(service.set('PLANTED', 'planted-value'));
    await expectRefused(service.remove('MINE'));
    await expectRefused(
      service.resolve(CAPABILITY, { owner: { userId: approverId, clientId }, name: 'MINE', purpose: { reason: 'step' } }),
    );

    const events = audit.logAuditEvent.mock.calls.map(([params]) => params as Record<string, any>);
    expect(events.map((event) => event.action)).toEqual([
      USER_SECRET_AUDIT_ACTIONS.list,
      USER_SECRET_AUDIT_ACTIONS.set,
      USER_SECRET_AUDIT_ACTIONS.remove,
      USER_SECRET_AUDIT_ACTIONS.resolve,
    ]);
    for (const event of events) {
      expect(event).toMatchObject({
        resourceType: 'user_secret',
        source: 'core.UserKeychainService@1.0.0',
        success: false,
        errorMessage: 'APPROVED_STEP',
        user: approverId,
        actorId: approverId,
        organizationId: clientId,
        metadata: expect.objectContaining({
          refusedBecause: 'approved_step',
          approvalRequestId: 'request-1',
          instanceId: 'instance-1',
          executionId: 'pointer-1',
          stepId: 'probe',
          stepType: 'module_step',
        }),
      });
    }
    // Neither the attempted name nor the attempted value is in the audit data.
    expect(JSON.stringify(events)).not.toContain('planted-value');
  });

  it('writes the refusal to the context\'s audit service, not one passed in props', async () => {
    const { audit, props, lent } = await setup();
    const elsewhere = { logAuditEvent: jest.fn(async () => undefined) };
    await expectRefused(new UserKeychainService({ ...props, auditService: elsewhere }, lent).list());
    expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(elsewhere.logAuditEvent).not.toHaveBeenCalled();
  });

  it('refuses even when the audit event cannot be written', async () => {
    const { audit, props, lent, snapshot } = await setup();
    audit.logAuditEvent.mockRejectedValue(new Error('audit store down'));
    const before = snapshot();
    await expectRefused(new UserKeychainService(props, lent).set('PLANTED', 'planted-value'));
    expect(snapshot()).toBe(before);
  });

  describe('contexts derived or copied from the lent one', () => {
    const routes: Array<[string, (lent: any) => any]> = [
      ['a spread copy', (lent) => ({ ...lent })],
      ['Object.assign onto a new object', (lent) => Object.assign({}, lent)],
      ['an object whose prototype is the lent context', (lent) => Object.create(lent)],
      ['a new object that takes its user and client', (lent) => ({ user: lent.user, partner: lent.partner, log: jest.fn() })],
      ['the lent context after its user was swapped for a copy', (lent) => {
        lent.user = { ...lent.user };
        return lent;
      }],
    ];

    it.each(routes)('refuses %s', async (_label, derive) => {
      const { props, lent, snapshot } = await setup();
      const before = snapshot();
      const service = new UserKeychainService(props, derive(lent));
      await expectRefused(service.list());
      await expectRefused(service.set('PLANTED', 'planted-value'));
      await expectRefused(service.remove('MINE'));
      expect(snapshot()).toBe(before);
    });

    it('refuses a service obtained through a copied getService bound to the lent context', async () => {
      const { props, lent } = await setup();
      // What ReactoryContext does: getService is bound to the context it was built on.
      lent.getService = function getService(this: any) {
        return new UserKeychainService(props, this);
      }.bind(lent);
      const copy = { ...lent, user: { _id: lent.user._id } };
      await expectRefused(copy.getService('core.UserKeychainService@1.0.0').list());
    });
  });

  it('an instance built with the lent context keeps refusing after its context is replaced', async () => {
    const { audit, props, lent, snapshot } = await setup();
    const before = snapshot();
    const service = new UserKeychainService(props, lent);
    service.context = contextFor(approverId, audit) as any;
    await expectRefused(service.list());
    await expectRefused(service.set('PLANTED', 'planted-value'));
    await expectRefused(service.remove('MINE'));
    expect(snapshot()).toBe(before);
  });

  describe('what does not change', () => {
    it('the approver\'s own context lists, sets and removes their keychain while a lent context exists', async () => {
      const { audit, props, lent } = await setup();
      await expectRefused(new UserKeychainService(props, lent).list());

      const own = new UserKeychainService(props, contextFor(approverId, audit));
      expect((await own.list()).map((entry) => entry.name)).toEqual(['MINE']);
      await own.set('SECOND', 'second-own-value');
      expect((await own.list()).map((entry) => entry.name)).toEqual(['MINE', 'SECOND']);
      expect(await own.remove('SECOND')).toBe(true);
      expect((await own.list()).map((entry) => entry.name)).toEqual(['MINE']);
    });

    it('server code resolves the approver\'s secret from a context that is not lent', async () => {
      const { resolveOwn } = await setup();
      expect(await resolveOwn()).toBe('approver-own-value');
    });
  });
});
