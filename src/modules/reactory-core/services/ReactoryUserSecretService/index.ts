import Reactory from '@reactorynet/reactory-core';
import {
  USER_SECRET_SERVICE_ID,
  ReactoryUserSecretErrorCode,
  ReactoryUserSecretInput,
  ReactoryUserSecretMetadata,
  ReactoryUserSecretOutcome,
} from '../../types/UserSecret';
import {
  ReactorySecretError,
  createSecret,
  listSecrets,
  resolveSecretForUse,
  revokeSecret,
  rotateSecret,
} from './secrets';

export { ReactorySecretError } from './secrets';

const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';

/** The part of the audit service this service uses. */
export interface ISecretAuditService {
  logAuditEvent(params: Record<string, any>): Promise<unknown>;
}

const denied = (
  code: ReactoryUserSecretErrorCode,
  message: string,
): ReactoryUserSecretOutcome => ({ success: false, code, message });

/**
 * The user secret wallet (WP-05, decision B: a `ReactorUserSecret` collection).
 *
 * A named credential the user holds - a git PAT, a provider key, a webhook
 * token - stored encrypted and returned as metadata only. No method here
 * returns a secret value to a caller: `resolveForUse` hands the plaintext to
 * server code and is not a GraphQL field.
 *
 * Confinement: every call is scoped to the owner's id, which the resolver takes
 * from `context.user._id` - a wallet operation never takes the owner from an
 * argument. An ADMIN may list and revoke for a user (support), but not resolve
 * their secret.
 *
 * Existing `ai-provider:*` credentials in `User.authentications[]` are not
 * touched: this service reads and writes its own collection only.
 */
export class ReactoryUserSecretService implements Reactory.Service.IReactoryDefaultService {
  name: string = 'ReactoryUserSecretService';
  nameSpace: string = 'core';
  version: string = '1.0.0';
  description: string = 'Stores per-user credentials encrypted; clients only ever see metadata';

  context: Reactory.Server.IReactoryContext;

  constructor(_props: unknown, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  /** The signed-in caller's own id, or null when the context carries no user. */
  private callerId(): string | null {
    const id = this.context?.user?._id;
    return id ? String(id) : null;
  }

  private isAdmin(): boolean {
    return typeof this.context?.hasRole === 'function' && this.context.hasRole('ADMIN') === true;
  }

  /** Owner only: a secret is written, rotated and resolved by its owner. */
  private ownerOnly(userId: string): ReactoryUserSecretOutcome | null {
    const caller = this.callerId();
    if (!caller) return denied('FORBIDDEN', 'Sign in to manage your secrets.');
    if (caller !== String(userId)) {
      return denied('FORBIDDEN', 'A secret belongs to its owner: you can only change your own.');
    }
    return null;
  }

  /** Owner, or an ADMIN for support (list and revoke only - never a value). */
  private ownerOrAdmin(userId: string): ReactoryUserSecretOutcome | null {
    const caller = this.callerId();
    if (!caller) return denied('FORBIDDEN', 'Sign in to manage your secrets.');
    if (caller === String(userId) || this.isAdmin()) return null;
    return denied('FORBIDDEN', 'A secret belongs to its owner: only its owner or an administrator may list or revoke it.');
  }

  /** Saves a new secret. The value is encrypted before it is stored. */
  async create(userId: string, input: ReactoryUserSecretInput): Promise<ReactoryUserSecretOutcome> {
    const refused = this.ownerOnly(userId);
    if (refused) return refused;

    const outcome = await createSecret(String(userId), input);
    if (outcome.success) await this.audit('create', userId, outcome.secret);
    return outcome;
  }

  /**
   * The user's secrets, metadata only - never a value, never a ciphertext.
   *
   * A refusal throws `ReactorySecretError` rather than returning an outcome,
   * because the query is `[ReactoryUserSecret!]!` and has no error union to
   * answer with. The resolver always passes the caller's own id, so today the
   * refusal is unreachable over GraphQL; if a support (ADMIN) list entry point
   * is ever exposed, decide then whether to keep throwing.
   */
  async list(userId: string): Promise<ReactoryUserSecretMetadata[]> {
    const refused = this.ownerOrAdmin(userId);
    if (refused) throw new ReactorySecretError(refused.code, refused.message);

    return listSecrets(String(userId));
  }

  /** Replaces the value of an active secret and bumps `rotatedAt`. */
  async rotate(userId: string, key: string, secret: string): Promise<ReactoryUserSecretOutcome> {
    const refused = this.ownerOnly(userId);
    if (refused) return refused;

    const outcome = await rotateSecret(String(userId), key, secret);
    if (outcome.success && outcome.changed) await this.audit('rotate', userId, outcome.secret);
    return outcome;
  }

  /** Marks a secret revoked. The entry stays visible, so the history is kept. */
  async revoke(userId: string, key: string): Promise<ReactoryUserSecretOutcome> {
    const refused = this.ownerOrAdmin(userId);
    if (refused) return refused;

    const outcome = await revokeSecret(String(userId), key);
    if (outcome.success && outcome.changed) await this.audit('revoke', userId, outcome.secret);
    return outcome;
  }

  /**
   * The plaintext of an active secret, for server code that needs the
   * credential (the git runner in WP-07).
   *
   * Internal only: not a GraphQL field, and the resolver never calls it. It
   * refuses a revoked secret, and it refuses any caller but the owner - an
   * ADMIN included.
   */
  async resolveForUse(userId: string, key: string): Promise<string> {
    const refused = this.ownerOnly(userId);
    if (refused) throw new ReactorySecretError(refused.code, refused.message);

    return resolveSecretForUse(String(userId), key);
  }

  private auditService(): ISecretAuditService | null {
    try {
      return this.context?.getService
        ? (this.context.getService(AUDIT_SERVICE_ID) as unknown as ISecretAuditService)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Records that a secret was created, rotated or revoked.
   *
   * Metadata only: the value and its ciphertext are never in the entry. A
   * failed audit record does not undo the write that already happened - it is
   * logged instead, so the gap is visible.
   */
  private async audit(
    action: 'create' | 'rotate' | 'revoke',
    userId: string,
    secret?: ReactoryUserSecretMetadata,
  ): Promise<void> {
    if (!secret) return;
    const audit = this.auditService();
    if (!audit || typeof audit.logAuditEvent !== 'function') return;

    const caller = this.callerId();
    const actorType = caller && caller !== String(userId) && this.isAdmin() ? 'admin' : 'user';

    try {
      await audit.logAuditEvent({
        action: `user.secret.${action}`,
        source: USER_SECRET_SERVICE_ID,
        eventType: action === 'create' ? 'create' : 'update',
        resourceType: 'ReactorUserSecret',
        resourceId: secret.key,
        user: String(userId),
        actorType,
        metadata: {
          key: secret.key,
          label: secret.label,
          kind: secret.kind,
          host: secret.host,
        },
        moduleName: 'reactory-core',
        moduleVersion: '1.0.0',
      });
    } catch (error) {
      if (typeof this.context?.error === 'function') {
        this.context.error(`Could not record the ${action} of the secret "${secret.key}" in the audit log`, { error });
      }
    }
  }

  onStartup(): Promise<void> {
    return Promise.resolve();
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }

  setExecutionContext(context: Reactory.Server.IReactoryContext): boolean {
    this.context = context;
    return true;
  }
}

export const ReactoryUserSecretServiceDefinition: Reactory.Service.IReactoryServiceDefinition<ReactoryUserSecretService> = {
  id: USER_SECRET_SERVICE_ID,
  name: 'ReactoryUserSecretService',
  nameSpace: 'core',
  version: '1.0.0',
  description: 'Stores per-user credentials encrypted; clients only ever see metadata',
  service: (props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) =>
    new ReactoryUserSecretService(props, context),
  serviceType: 'data',
  dependencies: [],
  tags: ['secret', 'credential', 'wallet', 'git'],
};

export default ReactoryUserSecretServiceDefinition;
