import {
  ENCRYPTION_NOT_CONFIGURED_MESSAGE,
  ReactorySecretError,
  createSecret,
  listSecrets,
  resolveSecretForUse,
  revokeSecret,
  rotateSecret,
  toMetadata,
} from '../secrets';
import * as credentialEncryption from '../../../utils/credentialEncryption';
import { decryptCredential } from '../../../utils/credentialEncryption';
import { secretStore } from './support/secretModelHarness';
import { ReactorUserSecret } from '@reactory/server-modules/reactory-core/models';

jest.mock('@reactory/server-modules/reactory-core/models', () =>
  require('./support/secretModelHarness').secretModelModule());

/**
 * WP-05 - the wallet at rest.
 *
 * Acceptance criteria 1-3 live here: a saved secret lists as metadata only, the
 * stored value is the `enc:` envelope rather than the plaintext, `resolveForUse`
 * returns the plaintext for an active entry and refuses a revoked one, and a
 * rotate/revoke leaves the timestamps the ticket asks for.
 */

// Obviously fake markers, not real-looking credentials: the assertions only need
// distinctive strings to search for. (Real-looking fixtures trip the secret scanner.)
const USER = 'user-1';
const OTHER_USER = 'user-2';
const VALUE = 'FAKE-PAT-VALUE-MARKER';
const ROTATED_VALUE = 'FAKE-ROTATED-PAT-MARKER';
const CREDENTIAL_KEY = 'FAKE-CREDENTIAL-KEY-MARKER';

const input = (overrides: Record<string, unknown> = {}) => ({
  key: 'github-pat',
  label: 'GitHub PAT (work)',
  kind: 'PAT' as const,
  secret: VALUE,
  host: 'github.com',
  ...overrides,
});

/** A serialised value must carry neither the plaintext nor the envelope. */
const leakOf = (...values: string[]) => new RegExp(values.join('|'));

/**
 * The mocked model, so a test can script one call where the store misbehaves:
 * a lost race on the unique (user,key) index, a storage failure, or an update
 * that does not land. Each `...Once` below is consumed by the call under test.
 */
const model = ReactorUserSecret as unknown as {
  find: jest.Mock;
  findOne: jest.Mock;
  create: jest.Mock;
  updateOne: jest.Mock;
};

beforeEach(() => {
  secretStore.reset();
  jest.clearAllMocks();
  process.env.REACTORY_CREDENTIAL_KEY = CREDENTIAL_KEY;
});

afterAll(() => {
  delete process.env.REACTORY_CREDENTIAL_KEY;
});

describe('createSecret', () => {
  it('stores the encrypted envelope, never the plaintext', async () => {
    const outcome = await createSecret(USER, input());

    expect(outcome.success).toBe(true);
    const stored = secretStore.all()[0];
    expect(stored.ciphertext).toMatch(/^enc:/);
    expect(stored.ciphertext).not.toContain(VALUE);
    expect(decryptCredential(stored.ciphertext)).toBe(VALUE);
  });

  it('answers with metadata only - no secret, no ciphertext', async () => {
    const outcome = await createSecret(USER, input());
    const listed = await listSecrets(USER);

    const ciphertext = secretStore.all()[0].ciphertext;
    const leak = leakOf(VALUE, ciphertext);
    expect(JSON.stringify(outcome)).not.toMatch(leak);
    expect(JSON.stringify(listed)).not.toMatch(leak);
    expect(outcome.secret).toEqual({
      key: 'github-pat',
      label: 'GitHub PAT (work)',
      kind: 'PAT',
      host: 'github.com',
      createdAt: expect.any(Date),
      rotatedAt: null,
      lastUsedAt: null,
      revokedAt: null,
      revoked: false,
    });
    expect(listed).toHaveLength(1);
    expect(Object.keys(listed[0]).sort()).toEqual(
      ['createdAt', 'host', 'key', 'kind', 'label', 'lastUsedAt', 'revoked', 'revokedAt', 'rotatedAt'],
    );
  });

  it('scopes the entry to the owner it was created for', async () => {
    await createSecret(USER, input());

    expect(await listSecrets(OTHER_USER)).toEqual([]);
    await expect(resolveSecretForUse(OTHER_USER, 'github-pat')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a key the user already has', async () => {
    await createSecret(USER, input());
    const second = await createSecret(USER, input({ secret: ROTATED_VALUE }));

    expect(second).toMatchObject({ success: false, code: 'KEY_TAKEN' });
    expect(secretStore.all()).toHaveLength(1);
  });

  it('refuses a revoked key too, because the row stays for the audit trail', async () => {
    await createSecret(USER, input());
    await revokeSecret(USER, 'github-pat');

    const again = await createSecret(USER, input());
    expect(again).toMatchObject({ success: false, code: 'KEY_TAKEN' });
    expect(again.message).toMatch(/revoked/i);
  });

  it('validates the key, kind, label and value before storing anything', async () => {
    expect(await createSecret(USER, input({ key: '../etc/passwd' }))).toMatchObject({ code: 'INVALID_KEY' });
    expect(await createSecret(USER, input({ kind: 'SSH_KEY' as any }))).toMatchObject({ code: 'INVALID_KIND' });
    expect(await createSecret(USER, input({ label: '  ' }))).toMatchObject({ code: 'INVALID_LABEL' });
    expect(await createSecret(USER, input({ secret: '' }))).toMatchObject({ code: 'INVALID_SECRET' });
    expect(secretStore.all()).toHaveLength(0);
  });

  it('normalises the host and keeps an empty host as null', async () => {
    await createSecret(USER, input({ key: 'a', host: '  GitHub.COM ' }));
    await createSecret(USER, input({ key: 'b', host: '   ' }));
    await createSecret(USER, input({ key: 'c', host: undefined }));

    expect(secretStore.all().map((record) => record.host)).toEqual(['github.com', null, null]);
  });

  it('turns a lost unique-(user,key) race into KEY_TAKEN, not a storage failure', async () => {
    // Two requests pass the pre-check before either writes: the second loses
    // the unique index. That must read as "you already have this key".
    secretStore.create({ user: USER, key: 'github-pat', label: 'the other request', kind: 'PAT', ciphertext: 'enc:x:y:z' });
    model.findOne.mockResolvedValueOnce(null);

    const outcome = await createSecret(USER, input());

    expect(outcome).toMatchObject({ success: false, code: 'KEY_TAKEN' });
    expect(outcome.message).toContain('already have a secret named "github-pat"');
    expect(secretStore.all()).toHaveLength(1);
    expect(model.create).toHaveBeenCalledTimes(1);
  });

  it('rethrows a storage failure that is not a duplicate key', async () => {
    model.create.mockRejectedValueOnce(new Error('FAKE-WRITE-FAILURE-MARKER'));

    await expect(createSecret(USER, input())).rejects.toThrow('FAKE-WRITE-FAILURE-MARKER');
    expect(secretStore.all()).toHaveLength(0);
  });

  it('rethrows an encryption failure that is not a missing key', async () => {
    // A missing key is the wallet's own ENCRYPTION_NOT_CONFIGURED; anything
    // else that breaks in the crypto layer is a real failure and must surface.
    const spy = jest.spyOn(credentialEncryption, 'encryptCredential')
      .mockImplementationOnce(() => { throw new Error('FAKE-CRYPTO-FAILURE-MARKER'); });

    await expect(createSecret(USER, input())).rejects.toThrow('FAKE-CRYPTO-FAILURE-MARKER');
    expect(secretStore.all()).toHaveLength(0);

    spy.mockRestore();
  });

  it('reports a missing encryption key as a configuration problem, not a failure', async () => {
    delete process.env.REACTORY_CREDENTIAL_KEY;

    const outcome = await createSecret(USER, input());

    expect(outcome).toMatchObject({ success: false, code: 'ENCRYPTION_NOT_CONFIGURED' });
    expect(outcome.message).toBe(ENCRYPTION_NOT_CONFIGURED_MESSAGE);
    expect(outcome.message).toContain('REACTORY_CREDENTIAL_KEY');
    expect(secretStore.all()).toHaveLength(0);
  });
});

describe('resolveForUse', () => {
  it('returns the plaintext for an active entry and stamps lastUsedAt', async () => {
    await createSecret(USER, input());

    await expect(resolveSecretForUse(USER, 'github-pat')).resolves.toBe(VALUE);
    expect(secretStore.all()[0].lastUsedAt).toBeInstanceOf(Date);

    const [listed] = await listSecrets(USER);
    expect(listed.lastUsedAt).toBeInstanceOf(Date);
  });

  it('refuses a revoked entry', async () => {
    await createSecret(USER, input());
    await revokeSecret(USER, 'github-pat');

    await expect(resolveSecretForUse(USER, 'github-pat')).rejects.toMatchObject({ code: 'REVOKED' });
  });

  it('refuses a key that does not exist', async () => {
    await expect(resolveSecretForUse(USER, 'nope')).rejects.toBeInstanceOf(ReactorySecretError);
    await expect(resolveSecretForUse(USER, 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports a missing encryption key as a configuration problem', async () => {
    await createSecret(USER, input());
    delete process.env.REACTORY_CREDENTIAL_KEY;

    await expect(resolveSecretForUse(USER, 'github-pat')).rejects.toMatchObject({
      code: 'ENCRYPTION_NOT_CONFIGURED',
      message: ENCRYPTION_NOT_CONFIGURED_MESSAGE,
    });
  });

  it('refuses a row that has no stored value', async () => {
    secretStore.create({ user: USER, key: 'empty', label: 'Empty', kind: 'OTHER', ciphertext: '' });
    secretStore.create({ user: USER, key: 'absent', label: 'Absent', kind: 'OTHER' });

    const empty = await resolveSecretForUse(USER, 'empty').catch((error) => error);
    const absent = await resolveSecretForUse(USER, 'absent').catch((error) => error);

    [empty, absent].forEach((error) => {
      expect(error).toBeInstanceOf(ReactorySecretError);
      expect(error).toMatchObject({ code: 'NOT_FOUND' });
      expect(error.message).toBe('The secret "' + (error === empty ? 'empty' : 'absent') + '" has no stored value.');
    });
  });

  it('rethrows a decrypt failure that is not a key problem', async () => {
    // A corrupt stored value is not a refusal: the caller must see the error.
    secretStore.create({ user: USER, key: 'broken', label: 'Broken', kind: 'OTHER', ciphertext: 'enc:onlytwo:parts' });

    const error = await resolveSecretForUse(USER, 'broken').catch((caught) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ReactorySecretError);
    expect(error.message).toBe('Invalid encrypted credential format');
  });

  it('still returns the plaintext when the lastUsedAt stamp does not land', async () => {
    await createSecret(USER, input());
    model.updateOne.mockRejectedValueOnce(new Error('FAKE-UPDATE-FAILURE-MARKER'));

    await expect(resolveSecretForUse(USER, 'github-pat')).resolves.toBe(VALUE);
    expect(secretStore.all()[0].lastUsedAt).toBeNull();
  });
});

describe('rotateSecret', () => {
  it('replaces the stored value and bumps rotatedAt', async () => {
    await createSecret(USER, input());
    const record = secretStore.all()[0];
    const beforeCiphertext = record.ciphertext;

    const outcome = await rotateSecret(USER, 'github-pat', ROTATED_VALUE);

    expect(outcome.success).toBe(true);
    expect(beforeCiphertext).not.toContain(ROTATED_VALUE);
    expect(record.ciphertext).not.toBe(beforeCiphertext);
    expect(decryptCredential(record.ciphertext)).toBe(ROTATED_VALUE);
    expect(record.rotatedAt).toBeInstanceOf(Date);
    expect(outcome.secret.rotatedAt).toBeInstanceOf(Date);
    await expect(resolveSecretForUse(USER, 'github-pat')).resolves.toBe(ROTATED_VALUE);

    // The rotation keeps the metadata and does not add a second row.
    expect(secretStore.all()).toHaveLength(1);
    expect(outcome.secret).toMatchObject({ key: 'github-pat', label: 'GitHub PAT (work)', kind: 'PAT', host: 'github.com' });
  });

  it('refuses a revoked entry and a missing one', async () => {
    await createSecret(USER, input());
    await revokeSecret(USER, 'github-pat');

    expect(await rotateSecret(USER, 'github-pat', ROTATED_VALUE)).toMatchObject({ code: 'REVOKED' });
    expect(await rotateSecret(USER, 'nope', ROTATED_VALUE)).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('validates the key and the new value before touching the entry', async () => {
    await createSecret(USER, input());
    const record = secretStore.all()[0];
    const beforeCiphertext = record.ciphertext;

    expect(await rotateSecret(USER, '../etc/passwd', ROTATED_VALUE)).toMatchObject({ code: 'INVALID_KEY' });
    expect(await rotateSecret(USER, 'github-pat', '')).toMatchObject({ code: 'INVALID_SECRET' });
    expect(await rotateSecret(USER, 'github-pat', undefined as any)).toMatchObject({ code: 'INVALID_SECRET' });

    expect(record.ciphertext).toBe(beforeCiphertext);
    expect(record.rotatedAt).toBeNull();
  });

  it('rethrows an encryption failure that is not a missing key on rotate', async () => {
    await createSecret(USER, input());
    const spy = jest.spyOn(credentialEncryption, 'encryptCredential')
      .mockImplementationOnce(() => { throw new Error('FAKE-CRYPTO-FAILURE-MARKER'); });

    await expect(rotateSecret(USER, 'github-pat', ROTATED_VALUE)).rejects.toThrow('FAKE-CRYPTO-FAILURE-MARKER');
    expect(secretStore.all()[0].rotatedAt).toBeNull();

    spy.mockRestore();
  });

  it('reports a missing encryption key as a configuration problem on rotate', async () => {
    await createSecret(USER, input());
    delete process.env.REACTORY_CREDENTIAL_KEY;

    const outcome = await rotateSecret(USER, 'github-pat', ROTATED_VALUE);

    expect(outcome).toMatchObject({ success: false, code: 'ENCRYPTION_NOT_CONFIGURED' });
    expect(outcome.message).toBe(ENCRYPTION_NOT_CONFIGURED_MESSAGE);
    expect(secretStore.all()[0].rotatedAt).toBeNull();
  });
});

describe('revokeSecret', () => {
  it('sets revokedAt and keeps the row, listed as revoked', async () => {
    await createSecret(USER, input());

    const outcome = await revokeSecret(USER, 'github-pat');

    expect(outcome.success).toBe(true);
    expect(secretStore.all()).toHaveLength(1);
    expect(secretStore.all()[0].revokedAt).toBeInstanceOf(Date);

    const [listed] = await listSecrets(USER);
    expect(listed.revoked).toBe(true);
    expect(listed.revokedAt).toBeInstanceOf(Date);
  });

  it('is idempotent: revoking twice reports no further change', async () => {
    await createSecret(USER, input());
    await revokeSecret(USER, 'github-pat');
    const firstRevokedAt = secretStore.all()[0].revokedAt;

    const second = await revokeSecret(USER, 'github-pat');

    expect(second.success).toBe(true);
    expect(second.changed).toBe(false);
    expect(secretStore.all()[0].revokedAt).toEqual(firstRevokedAt);
  });

  it('refuses a key that does not exist', async () => {
    expect(await revokeSecret(USER, 'nope')).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a key that is not a valid name', async () => {
    expect(await revokeSecret(USER, 'not a key!')).toMatchObject({ code: 'INVALID_KEY' });
  });
});

describe('listSecrets', () => {
  it('lists one user only, sorted by key', async () => {
    await createSecret(USER, input({ key: 'zeta', host: 'gitlab.com' }));
    await createSecret(USER, input({ key: 'alpha' }));
    await createSecret(OTHER_USER, input({ key: 'theirs' }));

    const listed = await listSecrets(USER);

    expect(listed.map((secret) => secret.key)).toEqual(['alpha', 'zeta']);
  });

  it('treats a driver result that is not a list as no secrets', async () => {
    model.find.mockResolvedValueOnce(null as any);

    expect(await listSecrets(USER)).toEqual([]);
  });
});

describe('toMetadata', () => {
  it('fills every absent field, so a read path never emits undefined', () => {
    expect(toMetadata({ key: 'k', label: 'l', kind: 'OTHER' })).toEqual({
      key: 'k',
      label: 'l',
      kind: 'OTHER',
      host: null,
      createdAt: null,
      rotatedAt: null,
      lastUsedAt: null,
      revokedAt: null,
      revoked: false,
    });
  });

  it('reports revoked from revokedAt and never carries a stored value', () => {
    const at = new Date('2026-12-31T00:00:00.000Z');
    const metadata: any = toMetadata({ key: 'k', label: 'l', kind: 'PAT', revokedAt: at, ciphertext: 'enc:a:b:c' } as any);

    expect(metadata.revoked).toBe(true);
    expect(metadata.revokedAt).toBe(at);
    expect(metadata).not.toHaveProperty('ciphertext');
  });
});
