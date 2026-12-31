import ReactoryUserSecretResolver from '../ReactoryUserSecretResolver';
import { ReactoryUserSecretService } from '../../../services/ReactoryUserSecretService';
import { USER_SECRET_SERVICE_ID } from '../../../types/UserSecret';
import { secretStore } from '../../../services/ReactoryUserSecretService/__tests__/support/secretModelHarness';

jest.mock('@reactory/server-modules/reactory-core/models', () =>
  require('../../../services/ReactoryUserSecretService/__tests__/support/secretModelHarness').secretModelModule());

/**
 * WP-05 - the GraphQL surface of the wallet.
 *
 * Acceptance criterion 1 and 5 through the resolver: the owner is always the
 * signed-in user (a `userId` in the arguments is ignored), nothing a query or
 * mutation returns carries the value or its ciphertext, and a refused write
 * comes back as the error union member.
 */

const OWNER = 'user-owner';
const OTHER_USER = 'user-other';
const VALUE = 'FAKE-PAT-VALUE-MARKER';
const ROTATED_VALUE = 'FAKE-ROTATED-PAT-MARKER';
const CREDENTIAL_KEY = 'FAKE-CREDENTIAL-KEY-MARKER';
const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';

const context = (userId: string, roles: string[] = ['USER']): any => {
  const audit = { logAuditEvent: jest.fn().mockResolvedValue(undefined) };
  const service = new ReactoryUserSecretService({} as any, {
    user: { _id: userId },
    hasRole: (role: string) => roles.includes(role),
    getService: (id: string) => (id === AUDIT_SERVICE_ID ? audit : null),
    error: jest.fn(),
    info: jest.fn(),
  } as any);

  return {
    user: { _id: userId },
    hasRole: jest.fn((role: string) => roles.includes(role)),
    getService: jest.fn((id: string) => (id === USER_SECRET_SERVICE_ID ? service : audit)),
    error: jest.fn(),
    info: jest.fn(),
  };
};

const args = (overrides: Record<string, unknown> = {}) => ({
  key: 'github-pat',
  label: 'GitHub PAT (work)',
  kind: 'PAT',
  secret: VALUE,
  host: 'github.com',
  ...overrides,
});

const resolver = new ReactoryUserSecretResolver() as any;

beforeEach(() => {
  secretStore.reset();
  process.env.REACTORY_CREDENTIAL_KEY = CREDENTIAL_KEY;
});

afterAll(() => {
  delete process.env.REACTORY_CREDENTIAL_KEY;
});

describe('ReactorySaveUserSecret', () => {
  it('saves the secret under the signed-in user and answers with the union member', async () => {
    const result = await resolver.save(null, args(), context(OWNER));

    expect(result).toMatchObject({
      __typename: 'ReactoryUserSecret',
      key: 'github-pat',
      label: 'GitHub PAT (work)',
      kind: 'PAT',
      host: 'github.com',
      revoked: false,
    });
    expect(secretStore.all()[0].user).toBe(OWNER);
  });

  it('ignores a user id smuggled into the arguments', async () => {
    const result = await resolver.save(null, args({ userId: OTHER_USER, user: OTHER_USER } as any), context(OWNER));

    expect(result.__typename).toBe('ReactoryUserSecret');
    expect(secretStore.all()).toHaveLength(1);
    expect(secretStore.all()[0].user).toBe(OWNER);
  });

  it('never returns the value or its ciphertext', async () => {
    const result = await resolver.save(null, args(), context(OWNER));
    const listed = await resolver.secrets(null, {}, context(OWNER));

    const ciphertext = secretStore.all()[0].ciphertext;
    const leak = new RegExp([VALUE, ciphertext].join('|'));
    expect(JSON.stringify(result)).not.toMatch(leak);
    expect(JSON.stringify(listed)).not.toMatch(leak);
  });

  it('reports a refused save as the error member, with a code', async () => {
    await resolver.save(null, args(), context(OWNER));
    const second = await resolver.save(null, args(), context(OWNER));

    expect(second).toMatchObject({ __typename: 'ReactoryUserSecretError', code: 'KEY_TAKEN' });
    expect(typeof second.message).toBe('string');
  });
});

describe('ReactoryUserSecrets', () => {
  it('lists only the caller\'s own secrets', async () => {
    await resolver.save(null, args(), context(OWNER));

    expect(await resolver.secrets(null, {}, context(OWNER))).toHaveLength(1);
    expect(await resolver.secrets(null, {}, context(OTHER_USER))).toEqual([]);
  });

  it('shows the revoked entry after a revoke', async () => {
    await resolver.save(null, args(), context(OWNER));
    const revoked = await resolver.revoke(null, { key: 'github-pat' }, context(OWNER));

    expect(revoked).toMatchObject({ __typename: 'ReactoryUserSecret', revoked: true });
    const listed = await resolver.secrets(null, {}, context(OWNER));
    expect(listed[0].revoked).toBe(true);
  });
});

describe('ReactoryRotateUserSecret', () => {
  it('replaces the value and reports rotatedAt', async () => {
    await resolver.save(null, args(), context(OWNER));
    const rotated = await resolver.rotate(null, { key: 'github-pat', secret: ROTATED_VALUE }, context(OWNER));

    expect(rotated).toMatchObject({ __typename: 'ReactoryUserSecret', key: 'github-pat' });
    expect(rotated.rotatedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(rotated)).not.toContain(ROTATED_VALUE);
  });

  it('refuses another user\'s key', async () => {
    await resolver.save(null, args(), context(OWNER));
    const rotated = await resolver.rotate(null, { key: 'github-pat', secret: ROTATED_VALUE }, context(OTHER_USER));

    expect(rotated).toMatchObject({ __typename: 'ReactoryUserSecretError', code: 'NOT_FOUND' });
  });
});

describe('ReactoryRevokeUserSecret', () => {
  it('refuses another user\'s key', async () => {
    await resolver.save(null, args(), context(OWNER));
    const revoked = await resolver.revoke(null, { key: 'github-pat' }, context(OTHER_USER));

    expect(revoked).toMatchObject({ __typename: 'ReactoryUserSecretError', code: 'NOT_FOUND' });
    expect(secretStore.all()[0].revokedAt).toBeNull();
  });
});

describe('the resolver class', () => {
  it('exposes no way to read a secret back', () => {
    const methods = Object.getOwnPropertyNames(ReactoryUserSecretResolver.prototype);

    expect(methods).toEqual(expect.arrayContaining(['secrets', 'save', 'rotate', 'revoke']));
    expect(methods).not.toContain('resolveForUse');
    expect(methods).not.toContain('secret');
  });
});
