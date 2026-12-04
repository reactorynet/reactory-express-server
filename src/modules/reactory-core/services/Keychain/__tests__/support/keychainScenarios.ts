/**
 * Behaviour of `UserKeychainService` and `rotateUserSecrets`, written once and
 * run twice: against the in-memory model (`UserKeychainService.test.ts`, unit
 * pass) and against a real MongoDB (`UserKeychainService.mongo.test.ts`,
 * integration pass). The second run shows that the in-memory model agrees
 * with MongoDB on every query the keychain makes, including the unique index
 * and the `select: false` crypto fields.
 *
 * Keys are random per run. Nothing here is real key material.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { loadSecretKeyring, parseSecretKeys, SecretKeyring } from '../../../../../../security/secretCrypto';
import UserKeychainService, {
  IAuditWriter,
  IUserSecretPurpose,
  USER_SECRET_AUDIT_ACTIONS,
} from '../../UserKeychainService';
import { issueUserKeychainCapability } from '../../capability';
import { UserKeychainError } from '../../errors';
import { rotateUserSecrets } from '../../rotation';

/** Every document a scenario writes belongs to one of these users, random per run. */
export interface KeychainScope {
  userIds: string[];
}

export interface KeychainHarness {
  /** The model the service under test should use. */
  model: any;
  /** Remove the scope's documents. Called before each test. */
  reset(scope: KeychainScope): Promise<void>;
  /** The scope's documents, with `ciphertext` and `salt`. */
  documents(scope: KeychainScope): Promise<Record<string, any>[]>;
  /** Overwrite fields of one stored document, as a direct database edit would. */
  edit(id: unknown, fields: Record<string, unknown>): Promise<void>;
}

const hex = () => new mongoose.Types.ObjectId().toHexString();
const testKey = () => crypto.randomBytes(24).toString('base64');

const CAPABILITY = issueUserKeychainCapability('test.keychain-scenarios');
const PURPOSE: IUserSecretPurpose = { reason: 'scenario test', workflowId: 'test.flow@1.0.0', instanceId: 'i-1' };

const expectKeychainError = async (promise: Promise<unknown>, code: string) => {
  await expect(promise).rejects.toBeInstanceOf(UserKeychainError);
  await expect(promise).rejects.toMatchObject({ code });
};

export const describeUserKeychain = (label: string, getHarness: () => KeychainHarness) => {
  describe(label, () => {
    let harness: KeychainHarness;
    let tick: number;
    let keyring: SecretKeyring;
    let auditEvents: Record<string, any>[];
    let auditFails: boolean;

    const clock = () => new Date(Date.UTC(2026, 11, 4, 9, 0, 0, tick++));

    const alice = hex();
    const bob = hex();
    const clientA = hex();
    const clientB = hex();
    const scope: KeychainScope = { userIds: [alice, bob] };

    const oldKey = testKey();
    const newKey = testKey();
    const oldKeyring = () => parseSecretKeys(`old:${oldKey}`);
    const rotatedKeyring = () => parseSecretKeys(`new:${newKey},old:${oldKey}`);

    const audit: IAuditWriter = {
      logAuditEvent: async (params) => {
        if (auditFails) throw new Error('audit store unavailable');
        auditEvents.push(JSON.parse(JSON.stringify(params)));
        return params;
      },
    };

    const contextFor = (userId: string | null, clientId: string | null) =>
      ({
        user: userId ? { _id: new mongoose.Types.ObjectId(userId) } : null,
        partner: clientId ? { _id: new mongoose.Types.ObjectId(clientId), key: 'test-client' } : null,
        hasRole: (role: string) => Boolean(userId) && role === 'USER',
        log: (): void => undefined,
        getService: (): null => null,
      }) as any;

    const keychain = (userId: string | null, clientId: string | null) =>
      new UserKeychainService(
        {
          model: harness.model,
          keyring: () => keyring as SecretKeyring,
          auditService: audit,
          now: clock,
        },
        contextFor(userId, clientId),
      );

    /** A service whose keyring behaves like an unset environment. */
    const keychainWithoutKeys = (userId: string, clientId: string) =>
      new UserKeychainService(
        { model: harness.model, keyring: () => loadSecretKeyring({}), auditService: audit, now: clock },
        contextFor(userId, clientId),
      );

    const resolver = (userId: string, clientId: string) => keychain(userId, clientId);

    beforeEach(async () => {
      harness = getHarness();
      tick = 0;
      keyring = oldKeyring();
      auditEvents = [];
      auditFails = false;
      await harness.reset(scope);
    });

    // -----------------------------------------------------------------------
    // The caller's own keychain
    // -----------------------------------------------------------------------

    describe('set, list and remove', () => {
      it('stores, lists and removes a secret for the caller', async () => {
        const mine = keychain(alice, clientA);
        const saved = await mine.set('GITHUB_TOKEN', 'value-alpha', 'For the release workflow');
        expect(saved).toEqual({
          name: 'GITHUB_TOKEN',
          description: 'For the release workflow',
          createdAt: expect.any(Date),
          updatedAt: expect.any(Date),
          lastUsedAt: null,
        });

        await mine.set('api.key-2', 'value-beta');
        expect((await mine.list()).map((s) => s.name)).toEqual(['GITHUB_TOKEN', 'api.key-2']);

        expect(await mine.remove('GITHUB_TOKEN')).toBe(true);
        expect(await mine.remove('GITHUB_TOKEN')).toBe(false);
        expect((await mine.list()).map((s) => s.name)).toEqual(['api.key-2']);
      });

      it('never returns a value, a ciphertext or a salt from list or set', async () => {
        const mine = keychain(alice, clientA);
        const value = `value-${crypto.randomBytes(8).toString('hex')}`;
        const saved = await mine.set('TOKEN', value, 'described');
        const listed = await mine.list();

        for (const entry of [saved, ...listed]) {
          expect(Object.keys(entry).sort()).toEqual(['createdAt', 'description', 'lastUsedAt', 'name', 'updatedAt']);
        }
        const [stored] = await harness.documents(scope);
        const serialised = JSON.stringify([saved, listed]);
        expect(serialised).not.toContain(value);
        expect(serialised).not.toContain(stored.ciphertext);
        expect(serialised).not.toContain(stored.salt);
      });

      it('stores only the encrypted record, bound to the active key id', async () => {
        await keychain(alice, clientA).set('TOKEN', 'value-alpha');
        const [stored] = await harness.documents(scope);
        expect(stored).toMatchObject({ name: 'TOKEN', kid: 'old' });
        expect(String(stored.userId)).toBe(alice);
        expect(String(stored.clientId)).toBe(clientA);
        expect(stored.ciphertext).toMatch(/^v1:/);
        expect(JSON.stringify(stored)).not.toContain('value-alpha');
      });

      it('replaces a value under the same name, keeping createdAt', async () => {
        const mine = keychain(alice, clientA);
        const first = await mine.set('TOKEN', 'value-one', 'first');
        const second = await mine.set('TOKEN', 'value-two');
        expect(second.createdAt.getTime()).toBe(first.createdAt.getTime());
        expect(second.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
        // An omitted description is kept; null clears it.
        expect(second.description).toBe('first');
        expect((await mine.set('TOKEN', 'value-three', null)).description).toBeNull();

        expect(await harness.documents(scope)).toHaveLength(1);
        await expect(resolver(alice, clientA).resolve(CAPABILITY, { owner: { userId: alice, clientId: clientA }, name: 'TOKEN', purpose: PURPOSE })).resolves.toBe('value-three');
      });

      it('keeps one record when the same name is set concurrently', async () => {
        const mine = keychain(alice, clientA);
        await Promise.all([mine.set('RACE', 'value-a'), mine.set('RACE', 'value-b'), mine.set('RACE', 'value-c')]);
        const stored = (await harness.documents(scope)).filter((doc) => doc.name === 'RACE');
        expect(stored).toHaveLength(1);
        const value = await resolver(alice, clientA).resolve(CAPABILITY, {
          owner: { userId: alice, clientId: clientA },
          name: 'RACE',
          purpose: PURPOSE,
        });
        expect(['value-a', 'value-b', 'value-c']).toContain(value);
      });

      it('audits set and remove without the value', async () => {
        const mine = keychain(alice, clientA);
        await mine.set('TOKEN', 'value-audited');
        await mine.set('TOKEN', 'value-audited-2');
        await mine.remove('TOKEN');
        await mine.remove('TOKEN');

        expect(auditEvents.map((e) => [e.action, e.eventType, e.success ?? true])).toEqual([
          [USER_SECRET_AUDIT_ACTIONS.set, 'create', true],
          [USER_SECRET_AUDIT_ACTIONS.set, 'update', true],
          [USER_SECRET_AUDIT_ACTIONS.remove, 'delete', true],
          [USER_SECRET_AUDIT_ACTIONS.remove, 'delete', false],
        ]);
        auditEvents.forEach((event) => {
          expect(event).toMatchObject({ user: alice, resourceType: 'user_secret', source: 'core.UserKeychainService@1.0.0' });
          expect(event.metadata).toMatchObject({ name: 'TOKEN', clientId: clientA });
        });
        expect(JSON.stringify(auditEvents)).not.toContain('value-audited');
      });
    });

    describe('isolation between users and clients', () => {
      beforeEach(async () => {
        await keychain(alice, clientA).set('SHARED_NAME', 'alice-in-a');
      });

      it("does not list another user's secrets or the same user's secrets in another client", async () => {
        expect(await keychain(bob, clientA).list()).toEqual([]);
        expect(await keychain(alice, clientB).list()).toEqual([]);
        expect((await keychain(alice, clientA).list()).map((s) => s.name)).toEqual(['SHARED_NAME']);
      });

      it("cannot overwrite another user's secret or the same user's secret in another client", async () => {
        await keychain(bob, clientA).set('SHARED_NAME', 'bob-in-a');
        await keychain(alice, clientB).set('SHARED_NAME', 'alice-in-b');

        expect(await harness.documents(scope)).toHaveLength(3);
        const read = (userId: string, clientId: string) =>
          resolver(userId, clientId).resolve(CAPABILITY, { owner: { userId, clientId }, name: 'SHARED_NAME', purpose: PURPOSE });
        await expect(read(alice, clientA)).resolves.toBe('alice-in-a');
        await expect(read(bob, clientA)).resolves.toBe('bob-in-a');
        await expect(read(alice, clientB)).resolves.toBe('alice-in-b');
      });

      it("cannot delete another user's secret or the same user's secret in another client", async () => {
        expect(await keychain(bob, clientA).remove('SHARED_NAME')).toBe(false);
        expect(await keychain(alice, clientB).remove('SHARED_NAME')).toBe(false);
        expect((await keychain(alice, clientA).list()).map((s) => s.name)).toEqual(['SHARED_NAME']);
      });

      it('refuses the anonymous caller and a caller without a client', async () => {
        await expectKeychainError(keychain(null, clientA).list(), 'UNAUTHENTICATED');
        await expectKeychainError(keychain(null, clientA).set('X', 'y'), 'UNAUTHENTICATED');
        await expectKeychainError(keychain(alice, null).list(), 'NO_CLIENT');
        await expectKeychainError(keychain(alice, null).remove('SHARED_NAME'), 'NO_CLIENT');
      });
    });

    describe('validation', () => {
      it('accepts letters, digits, "_", "-" and "." and refuses other names', async () => {
        const mine = keychain(alice, clientA);
        await expect(mine.set('a', 'v')).resolves.toMatchObject({ name: 'a' });
        await expect(mine.set('_x.y-Z_9', 'v')).resolves.toMatchObject({ name: '_x.y-Z_9' });
        await expect(mine.set('n'.repeat(128), 'v')).resolves.toMatchObject({ name: 'n'.repeat(128) });
        for (const bad of ['', ' ', 'a b', 'a/b', '$x', 'a:b', '.hidden', '-x', 'n'.repeat(129), 'ü', undefined, 42]) {
          await expectKeychainError(mine.set(bad as any, 'v'), 'INVALID_NAME');
        }
        await expectKeychainError(mine.remove('a b'), 'INVALID_NAME');
      });

      it('caps the value at 16 KiB and refuses empty or non-string values without echoing them', async () => {
        const mine = keychain(alice, clientA);
        await expect(mine.set('BIG', 'x'.repeat(16 * 1024))).resolves.toMatchObject({ name: 'BIG' });
        const tooBig = 'y'.repeat(16 * 1024 + 1);
        const failure = mine.set('BIG', tooBig);
        await expectKeychainError(failure, 'INVALID_VALUE');
        await failure.catch((error) => expect(error.message).not.toContain('yyyy'));
        // Multi-byte characters count in bytes.
        await expectKeychainError(mine.set('BIG', 'é'.repeat(8 * 1024 + 1)), 'INVALID_VALUE');
        await expectKeychainError(mine.set('EMPTY', ''), 'INVALID_VALUE');
        await expectKeychainError(mine.set('OBJ', { value: 'x' } as any), 'INVALID_VALUE');
        await expectKeychainError(mine.set('DESC', 'v', 'd'.repeat(501)), 'INVALID_DESCRIPTION');
        expect((await harness.documents(scope)).map((doc) => doc.name)).toEqual(['BIG']);
      });
    });

    describe('no key configured', () => {
      it('refuses to store with a clear message and stores nothing', async () => {
        const failure = keychainWithoutKeys(alice, clientA).set('TOKEN', 'value-alpha');
        await expectKeychainError(failure, 'KEYRING_MISSING');
        await failure.catch((error) => {
          expect(error.message).toBe(
            'Secrets cannot be stored: no encryption key is configured on this server. An administrator must set REACTORY_SECRET_KEYS.',
          );
        });
        expect(await harness.documents(scope)).toEqual([]);
        expect(auditEvents).toEqual([]);
      });

      it('still lists and removes, and refuses to resolve', async () => {
        await keychain(alice, clientA).set('TOKEN', 'value-alpha');
        const noKeys = keychainWithoutKeys(alice, clientA);
        expect((await noKeys.list()).map((s) => s.name)).toEqual(['TOKEN']);
        await expectKeychainError(
          noKeys.resolve(CAPABILITY, { owner: { userId: alice, clientId: clientA }, name: 'TOKEN', purpose: PURPOSE }),
          'KEYRING_MISSING',
        );
        expect(await noKeys.remove('TOKEN')).toBe(true);
      });
    });

    // -----------------------------------------------------------------------
    // resolve
    // -----------------------------------------------------------------------

    describe('resolve', () => {
      const owner = { userId: alice, clientId: clientA };

      beforeEach(async () => {
        await keychain(alice, clientA).set('TOKEN', 'value-alpha');
        auditEvents = [];
      });

      it('returns the value for the stated owner, whoever the calling context is', async () => {
        await expect(resolver(alice, clientA).resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: PURPOSE })).resolves.toBe('value-alpha');
        // A scheduled run may resolve from a system context: the owner is explicit.
        const system = new UserKeychainService({ model: harness.model, keyring: () => keyring as SecretKeyring, auditService: audit, now: clock }, contextFor(hex(), hex()));
        await expect(
          system.resolve(CAPABILITY, { owner: { userId: new mongoose.Types.ObjectId(alice), clientId: clientA.toUpperCase() }, name: 'TOKEN', purpose: PURPOSE }),
        ).resolves.toBe('value-alpha');
      });

      it('fails for a wrong owner', async () => {
        const anyone = resolver(alice, clientA);
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner: { userId: bob, clientId: clientA }, name: 'TOKEN', purpose: PURPOSE }), 'NOT_FOUND');
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner: { userId: alice, clientId: clientB }, name: 'TOKEN', purpose: PURPOSE }), 'NOT_FOUND');
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner: { userId: 'alice', clientId: clientA } as any, name: 'TOKEN', purpose: PURPOSE }), 'INVALID_OWNER');
      });

      it('fails when the stored record is moved to another user, client or name', async () => {
        const [stored] = await harness.documents(scope);
        const anyone = resolver(alice, clientA);

        await harness.edit(stored._id, { userId: new mongoose.Types.ObjectId(bob) });
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner: { userId: bob, clientId: clientA }, name: 'TOKEN', purpose: PURPOSE }), 'DECRYPT_FAILED');

        await harness.edit(stored._id, { userId: new mongoose.Types.ObjectId(alice), clientId: new mongoose.Types.ObjectId(clientB) });
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner: { userId: alice, clientId: clientB }, name: 'TOKEN', purpose: PURPOSE }), 'DECRYPT_FAILED');

        await harness.edit(stored._id, { clientId: new mongoose.Types.ObjectId(clientA), name: 'RENAMED' });
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner, name: 'RENAMED', purpose: PURPOSE }), 'DECRYPT_FAILED');

        await harness.edit(stored._id, { name: 'TOKEN' });
        await expect(anyone.resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: PURPOSE })).resolves.toBe('value-alpha');
      });

      it('fails for a service_invoke-shaped call: one plain object, no capability', async () => {
        const service = resolver(alice, clientA) as any;
        // What `service[method](params)` passes: a single object built from YAML.
        await expectKeychainError(service.resolve({ owner, name: 'TOKEN', purpose: PURPOSE }), 'CAPABILITY_REQUIRED');
        await expectKeychainError(service.resolve({ capability: CAPABILITY, owner, name: 'TOKEN', purpose: PURPOSE }), 'CAPABILITY_REQUIRED');
        // A look-alike, or a serialised copy of a real capability, is not one.
        await expectKeychainError(service.resolve({ holder: CAPABILITY.holder }, { owner, name: 'TOKEN', purpose: PURPOSE }), 'CAPABILITY_REQUIRED');
        await expectKeychainError(service.resolve(JSON.parse(JSON.stringify(CAPABILITY)), { owner, name: 'TOKEN', purpose: PURPOSE }), 'CAPABILITY_REQUIRED');
        await expectKeychainError(service.resolve(), 'CAPABILITY_REQUIRED');
        expect(auditEvents.every((event) => event.success === false && event.errorMessage === 'CAPABILITY_REQUIRED')).toBe(true);
        const [stored] = await harness.documents(scope);
        expect(stored.lastUsedAt).toBeNull();
      });

      it('needs a stated purpose', async () => {
        const anyone = resolver(alice, clientA);
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner, name: 'TOKEN' } as any), 'INVALID_PURPOSE');
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: { reason: '  ' } }), 'INVALID_PURPOSE');
        await expectKeychainError(anyone.resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: { reason: 'ok', stepId: 7 as any } }), 'INVALID_PURPOSE');
      });

      it('updates lastUsedAt and writes an audit event without the value', async () => {
        const anyone = resolver(alice, clientA);
        const before = await keychain(alice, clientA).list();
        expect(before[0].lastUsedAt).toBeNull();

        await expect(anyone.resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: PURPOSE })).resolves.toBe('value-alpha');
        const [first] = await keychain(alice, clientA).list();
        expect(first.lastUsedAt).toBeInstanceOf(Date);

        await anyone.resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: PURPOSE });
        const [second] = await keychain(alice, clientA).list();
        expect((second.lastUsedAt as Date).getTime()).toBeGreaterThan((first.lastUsedAt as Date).getTime());
        expect(second.updatedAt.getTime()).toBe(before[0].updatedAt.getTime());

        expect(auditEvents).toHaveLength(2);
        const [stored] = await harness.documents(scope);
        expect(auditEvents[0]).toMatchObject({
          action: USER_SECRET_AUDIT_ACTIONS.resolve,
          eventType: 'access',
          actorType: 'service',
          actorId: 'test.keychain-scenarios',
          user: alice,
          organizationId: clientA,
          resourceType: 'user_secret',
          resourceId: String(stored._id),
          metadata: { name: 'TOKEN', clientId: clientA, holder: 'test.keychain-scenarios', kid: 'old', purpose: PURPOSE },
        });
        expect(auditEvents[0].success).toBeUndefined();
        const serialised = JSON.stringify(auditEvents);
        expect(serialised).not.toContain('value-alpha');
        expect(serialised).not.toContain(stored.ciphertext);
      });

      it('audits a failed resolve and leaves lastUsedAt alone', async () => {
        await expectKeychainError(
          resolver(alice, clientA).resolve(CAPABILITY, { owner, name: 'MISSING', purpose: PURPOSE }),
          'NOT_FOUND',
        );
        expect(auditEvents).toEqual([
          expect.objectContaining({ action: USER_SECRET_AUDIT_ACTIONS.resolve, success: false, errorMessage: 'NOT_FOUND', user: alice }),
        ]);
      });

      it('returns nothing when the audit event cannot be written', async () => {
        auditFails = true;
        const failure = resolver(alice, clientA).resolve(CAPABILITY, { owner, name: 'TOKEN', purpose: PURPOSE });
        await expectKeychainError(failure, 'AUDIT_FAILED');
        const [stored] = await harness.documents(scope);
        expect(stored.lastUsedAt).toBeNull();
      });
    });

    // -----------------------------------------------------------------------
    // Rotation
    // -----------------------------------------------------------------------

    describe('rotation', () => {
      const owner = { userId: alice, clientId: clientA };
      const resolveWith = (ring: SecretKeyring, name = 'TOKEN') =>
        new UserKeychainService({ model: harness.model, keyring: () => ring, auditService: audit, now: clock }, contextFor(alice, clientA))
          .resolve(CAPABILITY, { owner, name, purpose: PURPOSE });
      const scopedModel = () => harness.model;

      beforeEach(async () => {
        await keychain(alice, clientA).set('TOKEN', 'value-alpha');
        await keychain(bob, clientB).set('OTHER', 'value-beta');
      });

      it('moves a record written under an old key to the active key, and it still resolves', async () => {
        const ring = rotatedKeyring();
        const dryRun = await rotateUserSecrets({ model: scopedModel(), keyring: ring, batchSize: 1 });
        const ours = (await harness.documents(scope)).map((doc) => doc.kid);
        expect(ours).toEqual(['old', 'old']);
        expect(dryRun).toMatchObject({ apply: false, activeKid: 'new', failed: [] });
        expect(dryRun.rotated).toBeGreaterThanOrEqual(2);

        const before = await harness.documents(scope);
        const applied = await rotateUserSecrets({ model: scopedModel(), keyring: ring, apply: true, batchSize: 1 });
        expect(applied.rotated).toBeGreaterThanOrEqual(2);
        expect(applied.failed.filter((f) => scope.userIds.includes(f.userId))).toEqual([]);

        const after = await harness.documents(scope);
        after.forEach((doc) => {
          const previous = before.find((b) => String(b._id) === String(doc._id)) as Record<string, any>;
          expect(doc.kid).toBe('new');
          expect(doc.ciphertext).not.toBe(previous.ciphertext);
          expect(doc.salt).not.toBe(previous.salt);
          expect(new Date(doc.updatedAt).getTime()).toBe(new Date(previous.updatedAt).getTime());
        });

        // Resolves with the new keyring, and with the new key alone: the old key is no longer needed.
        await expect(resolveWith(ring)).resolves.toBe('value-alpha');
        await expect(resolveWith(parseSecretKeys(`new:${newKey}`))).resolves.toBe('value-alpha');
        await expectKeychainError(resolveWith(oldKeyring()), 'UNKNOWN_KEY_ID');

        // Running again finds nothing of ours to do.
        const again = await rotateUserSecrets({ model: scopedModel(), keyring: ring, apply: true });
        const oursAfter = await harness.documents(scope);
        expect(oursAfter.map((doc) => doc.ciphertext)).toEqual(after.map((doc) => doc.ciphertext));
        expect(again.current).toBeGreaterThanOrEqual(2);
      });

      it('reports a record whose key is no longer in the keyring and leaves it as it is', async () => {
        const [stored] = (await harness.documents(scope)).filter((doc) => doc.name === 'TOKEN');
        const result = await rotateUserSecrets({ model: scopedModel(), keyring: parseSecretKeys(`new:${newKey}`), apply: true });
        expect(result.failed).toEqual(
          expect.arrayContaining([
            { id: String(stored._id), userId: alice, clientId: clientA, name: 'TOKEN', kid: 'old', code: 'UNKNOWN_KEY_ID' },
          ]),
        );
        const [unchanged] = (await harness.documents(scope)).filter((doc) => doc.name === 'TOKEN');
        expect(unchanged.ciphertext).toBe(stored.ciphertext);
        expect(unchanged.kid).toBe('old');
      });

      it('does not overwrite a value replaced while it runs', async () => {
        const ring = rotatedKeyring();
        keyring = ring;
        const model = harness.model;
        let replaced = false;
        // Between the read and the write, the user sets a new value.
        const racing = {
          find: (filter: any) => model.find(filter),
          updateOne: async (filter: any, update: any) => {
            if (!replaced) {
              replaced = true;
              await keychain(alice, clientA).set('TOKEN', 'value-new');
              await keychain(bob, clientB).set('OTHER', 'value-new-2');
            }
            return model.updateOne(filter, update);
          },
        };
        const result = await rotateUserSecrets({ model: racing, keyring: ring, apply: true });
        expect(result.skipped).toBeGreaterThanOrEqual(2);
        await expect(resolveWith(ring)).resolves.toBe('value-new');
        await expect(resolveWith(parseSecretKeys(`new:${newKey}`))).resolves.toBe('value-new');
      });
    });
  });
};
