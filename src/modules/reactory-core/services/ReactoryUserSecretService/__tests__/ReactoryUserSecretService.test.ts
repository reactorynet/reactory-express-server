import { ReactoryUserSecretService, ReactoryUserSecretServiceDefinition } from '../index';
import { secretStore } from './support/secretModelHarness';

jest.mock('@reactory/server-modules/reactory-core/models', () =>
  require('./support/secretModelHarness').secretModelModule());

/**
 * WP-05 - who may do what with a secret, and what the audit log is told.
 *
 * Acceptance criterion 5 is here: another user cannot read, rotate or revoke a
 * secret; an ADMIN may list and revoke for a user (support) but never resolve
 * one. Criterion 7: every create/rotate/revoke writes an audit entry that holds
 * no secret content.
 */

const OWNER = 'user-owner';
const OTHER_USER = 'user-other';
const ADMIN = 'user-admin';
const VALUE = 'FAKE-PAT-VALUE-MARKER';
const ROTATED_VALUE = 'FAKE-ROTATED-PAT-MARKER';
const CREDENTIAL_KEY = 'FAKE-CREDENTIAL-KEY-MARKER';
const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';

const input = (overrides: Record<string, unknown> = {}) => ({
  key: 'github-pat',
  label: 'GitHub PAT (work)',
  kind: 'PAT' as const,
  secret: VALUE,
  host: 'github.com',
  ...overrides,
});

interface Harness {
  service: ReactoryUserSecretService;
  audit: { logAuditEvent: jest.Mock };
  context: any;
}

const setup = (userId: string | null, roles: string[] = ['USER']): Harness => {
  const audit = { logAuditEvent: jest.fn().mockResolvedValue(undefined) };
  const context: any = {
    user: userId ? { _id: userId } : undefined,
    hasRole: jest.fn((role: string) => roles.includes(role)),
    getService: jest.fn((id: string) => (id === AUDIT_SERVICE_ID ? audit : null)),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  };
  return { service: new ReactoryUserSecretService({} as any, context), audit, context };
};

/** What the audit log was told, serialised - to search it for a secret. */
const auditPayloads = (audit: { logAuditEvent: jest.Mock }): string =>
  JSON.stringify(audit.logAuditEvent.mock.calls.map((call) => call[0]));

beforeEach(() => {
  secretStore.reset();
  process.env.REACTORY_CREDENTIAL_KEY = CREDENTIAL_KEY;
});

afterAll(() => {
  delete process.env.REACTORY_CREDENTIAL_KEY;
});

describe('the owner', () => {
  it('saves, lists, rotates and revokes their own secret', async () => {
    const { service } = setup(OWNER);

    const saved = await service.create(OWNER, input());
    expect(saved.success).toBe(true);

    const listed = await service.list(OWNER);
    expect(listed.map((secret) => secret.key)).toEqual(['github-pat']);

    const rotated = await service.rotate(OWNER, 'github-pat', ROTATED_VALUE);
    expect(rotated.success).toBe(true);

    const revoked = await service.revoke(OWNER, 'github-pat');
    expect(revoked.secret.revoked).toBe(true);
    await expect(service.resolveForUse(OWNER, 'github-pat')).rejects.toMatchObject({ code: 'REVOKED' });
  });

  it('lists metadata only - no value and no ciphertext reach the caller', async () => {
    const { service } = setup(OWNER);
    const saved = await service.create(OWNER, input());
    const listed = await service.list(OWNER);

    const ciphertext = secretStore.all()[0].ciphertext;
    const leak = new RegExp([VALUE, ciphertext].join('|'));
    expect(JSON.stringify(saved)).not.toMatch(leak);
    expect(JSON.stringify(listed)).not.toMatch(leak);
  });
});

describe('another user', () => {
  beforeEach(async () => {
    await setup(OWNER).service.create(OWNER, input());
  });

  it('cannot list, rotate or revoke the secret', async () => {
    const { service } = setup(OTHER_USER);

    await expect(service.list(OWNER)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await service.rotate(OWNER, 'github-pat', ROTATED_VALUE)).toMatchObject({ success: false, code: 'FORBIDDEN' });
    expect(await service.revoke(OWNER, 'github-pat')).toMatchObject({ success: false, code: 'FORBIDDEN' });

    // The stored entry is untouched.
    const stored = secretStore.all()[0];
    expect(stored.revokedAt).toBeNull();
    expect(stored.rotatedAt).toBeNull();
  });

  it('cannot resolve the secret for use', async () => {
    const { service } = setup(OTHER_USER);

    await expect(service.resolveForUse(OWNER, 'github-pat')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('cannot save a secret in someone else\'s name', async () => {
    const { service } = setup(OTHER_USER);

    expect(await service.create(OWNER, input({ key: 'planted' }))).toMatchObject({ success: false, code: 'FORBIDDEN' });
    expect(secretStore.all()).toHaveLength(1);
  });

  it('sees only their own secrets when listing their own', async () => {
    const { service } = setup(OTHER_USER);

    expect(await service.list(OTHER_USER)).toEqual([]);
  });
});

describe('an administrator', () => {
  beforeEach(async () => {
    await setup(OWNER).service.create(OWNER, input());
  });

  it('may list and revoke a user\'s secret for support', async () => {
    const { service, audit } = setup(ADMIN, ['ADMIN']);

    const listed = await service.list(OWNER);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ key: 'github-pat', revoked: false });

    const revoked = await service.revoke(OWNER, 'github-pat');
    expect(revoked.success).toBe(true);
    expect(secretStore.all()[0].revokedAt).toBeInstanceOf(Date);

    // Recorded as an administrator acting for the user.
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'user.secret.revoke',
      user: OWNER,
      actorType: 'admin',
    }));
  });

  it('may never resolve a user\'s secret', async () => {
    const { service } = setup(ADMIN, ['ADMIN']);

    await expect(service.resolveForUse(OWNER, 'github-pat')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('may not rotate or create for a user', async () => {
    const { service } = setup(ADMIN, ['ADMIN']);

    expect(await service.rotate(OWNER, 'github-pat', ROTATED_VALUE)).toMatchObject({ success: false, code: 'FORBIDDEN' });
    expect(await service.create(OWNER, input({ key: 'theirs' }))).toMatchObject({ success: false, code: 'FORBIDDEN' });
  });
});

describe('a caller with no signed-in user', () => {
  it('is refused everywhere', async () => {
    const { service } = setup(null, []);

    expect(await service.create(OWNER, input())).toMatchObject({ success: false, code: 'FORBIDDEN' });
    await expect(service.list(OWNER)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await service.revoke(OWNER, 'github-pat')).toMatchObject({ success: false, code: 'FORBIDDEN' });
  });
});

describe('the audit log', () => {
  it('records create, rotate and revoke with metadata only', async () => {
    const { service, audit } = setup(OWNER);

    await service.create(OWNER, input());
    await service.rotate(OWNER, 'github-pat', ROTATED_VALUE);
    await service.revoke(OWNER, 'github-pat');

    expect(audit.logAuditEvent.mock.calls.map((call) => call[0].action)).toEqual([
      'user.secret.create',
      'user.secret.rotate',
      'user.secret.revoke',
    ]);

    const ciphertexts = secretStore.all().map((record) => record.ciphertext);
    const payloads = auditPayloads(audit);
    expect(payloads).not.toContain(VALUE);
    expect(payloads).not.toContain(ROTATED_VALUE);
    ciphertexts.forEach((ciphertext) => expect(payloads).not.toContain(ciphertext));

    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      source: 'core.ReactoryUserSecretService@1.0.0',
      resourceType: 'ReactorUserSecret',
      resourceId: 'github-pat',
      user: OWNER,
      actorType: 'user',
      metadata: { key: 'github-pat', label: 'GitHub PAT (work)', kind: 'PAT', host: 'github.com' },
    }));
  });

  it('does not write an entry for a refused call', async () => {
    const { service, audit } = setup(OWNER);

    await service.rotate(OWNER, 'missing', ROTATED_VALUE);
    await service.revoke(OWNER, 'missing');

    expect(audit.logAuditEvent).not.toHaveBeenCalled();
  });

  it('does not undo a stored secret when the audit log is unavailable', async () => {
    const { service, context } = setup(OWNER);
    (context.getService as jest.Mock).mockImplementation(() => null);

    const saved = await service.create(OWNER, input());

    expect(saved.success).toBe(true);
    expect(secretStore.all()).toHaveLength(1);
  });

  it('keeps the write and reports the gap when logAuditEvent rejects', async () => {
    // The audit service is there but its write fails. The documented promise is
    // that a failed audit record does not undo the write: create, rotate and
    // revoke must still succeed, and the failure must be visible in the log.
    const { service, audit, context } = setup(OWNER);
    audit.logAuditEvent.mockRejectedValue(new Error('FAKE-AUDIT-FAILURE-MARKER'));

    const created = await service.create(OWNER, input());
    const rotated = await service.rotate(OWNER, 'github-pat', ROTATED_VALUE);
    const revoked = await service.revoke(OWNER, 'github-pat');

    expect(created.success).toBe(true);
    expect(rotated.success).toBe(true);
    expect(revoked.success).toBe(true);
    expect(revoked.secret.revoked).toBe(true);

    // The stored entry is exactly what the calls said they did.
    const stored = secretStore.all()[0];
    expect(secretStore.all()).toHaveLength(1);
    expect(stored.revokedAt).toBeInstanceOf(Date);
    expect(stored.rotatedAt).toBeInstanceOf(Date);

    // The audit attempt was made and its failure is logged, not swallowed silently.
    expect(audit.logAuditEvent).toHaveBeenCalledTimes(3);
    expect(context.error).toHaveBeenCalledTimes(3);
    const messages = (context.error as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(messages[0]).toContain('create');
    expect(messages[0]).toContain('github-pat');
    expect(messages[1]).toContain('rotate');
    expect(messages[2]).toContain('revoke');
    expect(messages.join(' ')).not.toContain(VALUE);
    expect(messages.join(' ')).not.toContain(ROTATED_VALUE);
  });

  it('keeps the write when looking the audit service up throws', async () => {
    const { service, context } = setup(OWNER);
    (context.getService as jest.Mock).mockImplementation((id: string) => {
      if (id === AUDIT_SERVICE_ID) throw new Error('FAKE-SERVICE-LOOKUP-FAILURE');
      return null;
    });

    const saved = await service.create(OWNER, input());

    expect(saved.success).toBe(true);
    expect(secretStore.all()).toHaveLength(1);
  });

  it('does not report an audit failure for a call that changed nothing', async () => {
    const { service, audit, context } = setup(OWNER);
    await service.create(OWNER, input());
    await service.revoke(OWNER, 'github-pat');
    (context.error as jest.Mock).mockClear();
    audit.logAuditEvent.mockClear();
    audit.logAuditEvent.mockRejectedValue(new Error('FAKE-AUDIT-FAILURE-MARKER'));

    // A second revoke reports no change, so there is nothing new to audit.
    const again = await service.revoke(OWNER, 'github-pat');

    expect(again.success).toBe(true);
    expect(again.changed).toBe(false);
    expect(audit.logAuditEvent).not.toHaveBeenCalled();
    expect(context.error).not.toHaveBeenCalled();
  });
});

describe('the service definition', () => {
  it('declares core.ReactoryUserSecretService@1.0.0 and builds a service instance', () => {
    expect(ReactoryUserSecretServiceDefinition.id).toBe('core.ReactoryUserSecretService@1.0.0');
    expect(ReactoryUserSecretServiceDefinition.name).toBe('ReactoryUserSecretService');
    expect(ReactoryUserSecretServiceDefinition.nameSpace).toBe('core');
    expect(ReactoryUserSecretServiceDefinition.version).toBe('1.0.0');

    const context: any = {
      user: { _id: OWNER },
      hasRole: (): boolean => true,
      getService: (): null => null,
    };
    const built = ReactoryUserSecretServiceDefinition.service({} as any, context);

    expect(built).toBeInstanceOf(ReactoryUserSecretService);
    expect(built.getExecutionContext()).toBe(context);
  });

  it('accepts a fresh execution context', () => {
    const { service } = setup(OWNER);
    const next: any = {
      user: { _id: OWNER },
      hasRole: (): boolean => false,
      getService: (): null => null,
    };

    expect(service.setExecutionContext(next)).toBe(true);
    expect(service.getExecutionContext()).toBe(next);
    return expect(service.onStartup()).resolves.toBeUndefined();
  });
});
