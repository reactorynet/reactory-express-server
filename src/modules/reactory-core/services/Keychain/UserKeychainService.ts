/**
 * UserKeychainService: each user's encrypted secrets, per Reactory client
 * (WP-11, plan section 3.6, decision D4).
 *
 * Registered as `core.UserKeychainService@1.0.0`.
 *
 * - `list()`, `set(name, value, description?)` and `remove(name)` act on the
 *   caller's own keychain in the current client: the user and partner of the
 *   context the service was obtained with. There is no parameter that names
 *   another user or client. GraphQL exposes these three.
 * - `resolve(capability, { owner, name, purpose })` returns a value for an
 *   owner the caller names. It needs a capability object issued by
 *   `./capability`, so it cannot be called from GraphQL or from a workflow
 *   `service_invoke` step. Every call is audited; a call whose audit event
 *   cannot be written returns nothing.
 *
 * Values are encrypted with `security/secretCrypto` under the active key,
 * bound to `[userId, clientId, name]`. A record copied to another user, client
 * or name does not decrypt. With no key configured the service refuses to
 * store (and to read) secrets; listing and removing still work.
 *
 * No method returns, logs or audits a value except `resolve`, which returns it.
 *
 * A context the server lent to a workflow step that runs under an approval
 * (`context/lentContexts.ts`) gives no access: from it, from anything derived
 * or copied from it, and from a service instance built with it, all four
 * methods are refused with `APPROVED_STEP` before anything is read or
 * changed, and the refusal is audited with the approver, the run and the step.
 */
import mongoose from 'mongoose';
import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import {
  decryptSecret,
  encryptSecret,
  loadSecretKeyring,
  SecretCryptoError,
  SecretKeyring,
  SecretRecord,
} from '@reactory/server-core/security/secretCrypto';
import { ILentContext, lentContextOf } from '@reactory/server-core/context/lentContexts';
import { isAnonymous } from '@reactory/server-modules/reactory-core/graph/directives/AuthDirective';
import UserSecret, { IUserSecret } from '@reactory/server-modules/reactory-core/models/UserSecret';
import type { IAuditLogParams } from '@reactory/server-modules/reactory-core/services/ReactoryAuditService';
import { userSecretAad } from './aad';
import { isUserKeychainCapability, UserKeychainCapability } from './capability';
import { USER_KEYCHAIN_SERVICE_ID, UserKeychainError, UserKeychainErrorCode } from './errors';
import { assertSecretName, assertSecretValue, normaliseSecretDescription } from './validation';

export { USER_KEYCHAIN_SERVICE_ID };

export const AUDIT_SERVICE_ID = 'core.ReactoryAuditService@1.0.0';

/** `resourceType` of every audit event this service writes. */
export const USER_SECRET_AUDIT_RESOURCE = 'user_secret';

export const USER_SECRET_AUDIT_ACTIONS = {
  /** Written only for a refused `list`; a listing is not audited. */
  list: 'user_secret.list',
  set: 'user_secret.set',
  remove: 'user_secret.remove',
  resolve: 'user_secret.resolve',
} as const;

/** What `list` and `set` return. Never a value. */
export interface IUserSecretMetadata {
  name: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

/** The owner of a keychain: a user in a Reactory client. */
export interface IUserKeychainOwner {
  userId: string | mongoose.Types.ObjectId;
  clientId: string | mongoose.Types.ObjectId;
}

/**
 * Why a secret is being resolved. Recorded in the audit event.
 * `reason` is required; the ids say which workflow run asked.
 */
export interface IUserSecretPurpose {
  reason: string;
  workflowId?: string;
  instanceId?: string;
  scheduleId?: string;
  stepId?: string;
}

export interface IUserSecretResolveRequest {
  owner: IUserKeychainOwner;
  name: string;
  purpose: IUserSecretPurpose;
}

export interface IAuditWriter {
  logAuditEvent(params: IAuditLogParams): Promise<unknown>;
}

export interface IUserKeychainServiceProps extends Partial<Reactory.Service.IReactoryServiceProps> {
  /** Replaces the `UserSecret` model (tests, the in-memory stand-in). */
  model?: typeof UserSecret;
  /** A keyring, or a function returning one. Default: read from the environment on each call. */
  keyring?: SecretKeyring | (() => SecretKeyring);
  /** Replaces the audit service. */
  auditService?: IAuditWriter;
  /** Clock. */
  now?: () => Date;
}

interface IOwnerIds {
  userId: string;
  clientId: string;
}

type UserSecretRow = IUserSecret & { _id: mongoose.Types.ObjectId };

const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;
const MAX_PURPOSE_FIELD_LENGTH = 200;
const PURPOSE_ID_FIELDS = ['workflowId', 'instanceId', 'scheduleId', 'stepId'] as const;

/** Lower-case hex of an ObjectId or a 24-character hex string, else null. */
const toObjectIdHex = (value: unknown): string | null => {
  if (value instanceof mongoose.Types.ObjectId) return value.toHexString();
  if (typeof value === 'string' && OBJECT_ID_HEX.test(value)) return value.toLowerCase();
  if (value && typeof value === 'object' && typeof (value as any).toHexString === 'function') {
    const hex = (value as any).toHexString();
    return typeof hex === 'string' && OBJECT_ID_HEX.test(hex) ? hex.toLowerCase() : null;
  }
  return null;
};

const objectId = (hex: string) => new mongoose.Types.ObjectId(hex);

const toMetadata = (row: Partial<IUserSecret>): IUserSecretMetadata => ({
  name: row.name as string,
  description: row.description ?? null,
  createdAt: row.createdAt as Date,
  updatedAt: row.updatedAt as Date,
  lastUsedAt: row.lastUsedAt ?? null,
});

/**
 * Service instances built with a lent context, and the record of the approved
 * execution each was built for. An instance keeps refusing even if its
 * `context` is later replaced.
 */
const builtFromLentContext = new WeakMap<object, ILentContext>();

type KeychainOperation = 'list' | 'set' | 'remove' | 'resolve';

const isDuplicateKey = (error: unknown): boolean =>
  Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === 11000;

@service({
  id: USER_KEYCHAIN_SERVICE_ID,
  nameSpace: 'core',
  name: 'UserKeychainService',
  version: '1.0.0',
  description:
    "Each user's encrypted secrets per client: list, set and remove your own; resolve needs a server-side capability. Values are never returned by list or set.",
  serviceType: 'security',
  secondaryTypes: ['data'],
  lifeCycle: 'instance',
  dependencies: [{ id: AUDIT_SERVICE_ID, alias: 'auditService' }],
})
export class UserKeychainService {
  name: string;
  nameSpace: string;
  version: string;

  context: Reactory.Server.IReactoryContext;

  private readonly props: IUserKeychainServiceProps;

  private readonly model: typeof UserSecret;

  private auditService: IAuditWriter | null;

  constructor(props: IUserKeychainServiceProps, context: Reactory.Server.IReactoryContext) {
    this.props = props || {};
    this.context = context;
    this.model = this.props.model || UserSecret;
    this.auditService = this.props.auditService || null;
    const lent = lentContextOf(context);
    if (lent) builtFromLentContext.set(this, lent);
  }

  /** Called by the service manager with the declared audit dependency. */
  setAuditService(auditService: IAuditWriter): void {
    if (!this.props.auditService && auditService) this.auditService = auditService;
  }

  // -------------------------------------------------------------------------
  // The caller's own keychain
  // -------------------------------------------------------------------------

  /** The caller's secrets in the current client, by name. Metadata only. */
  async list(): Promise<IUserSecretMetadata[]> {
    await this.refuseLentContext('list');
    const owner = this.caller();
    const rows = await this.model
      .find({ userId: objectId(owner.userId), clientId: objectId(owner.clientId) })
      .sort({ name: 1 })
      .lean();
    return (rows as UserSecretRow[]).map(toMetadata);
  }

  /**
   * Create or replace a secret in the caller's keychain for the current client.
   * `description`: omitted keeps the current one, null or blank clears it.
   * Returns the metadata, never the value.
   */
  async set(name: string, value: string, description?: string | null): Promise<IUserSecretMetadata> {
    await this.refuseLentContext('set');
    const owner = this.caller();
    const secretName = assertSecretName(name);
    const secretValue = assertSecretValue(value);
    const secretDescription = normaliseSecretDescription(description);

    let record: SecretRecord;
    try {
      record = await encryptSecret(
        secretValue,
        userSecretAad(owner.userId, owner.clientId, secretName),
        this.keyring(),
      );
    } catch (error) {
      throw this.toKeychainError(error, 'store', secretName);
    }

    const now = this.now();
    const filter = {
      userId: objectId(owner.userId),
      clientId: objectId(owner.clientId),
      name: secretName,
    };
    const $set: Record<string, unknown> = {
      ciphertext: record.ciphertext,
      kid: record.kid,
      salt: record.salt,
      updatedAt: now,
    };
    if (secretDescription !== undefined) $set.description = secretDescription;

    let saved: { row: UserSecretRow; created: boolean } | null = null;
    try {
      // Replace first; create when there is nothing to replace. A concurrent
      // create of the same name loses on the unique index and replaces instead.
      for (let attempt = 0; attempt < 2 && !saved; attempt += 1) {
        const replaced = (await this.model
          .findOneAndUpdate(filter, { $set }, { new: true })
          .lean()) as UserSecretRow | null;
        if (replaced) {
          saved = { row: replaced, created: false };
          break;
        }
        try {
          const created = await this.model.create({
            ...filter,
            ...$set,
            description: secretDescription ?? null,
            createdAt: now,
            lastUsedAt: null,
          });
          saved = { row: created.toObject() as UserSecretRow, created: true };
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
      }
    } catch (error) {
      throw this.toKeychainError(error, 'store', secretName);
    }
    if (!saved) {
      throw this.toKeychainError(new Error('secret changed concurrently'), 'store', secretName);
    }

    this.log('info', `${saved.created ? 'Created' : 'Replaced'} secret "${secretName}"`, owner);
    await this.audit(
      {
        action: USER_SECRET_AUDIT_ACTIONS.set,
        eventType: saved.created ? 'create' : 'update',
        actorType: 'user',
        user: owner.userId,
        organizationId: owner.clientId,
        resourceId: String(saved.row._id),
        metadata: { name: secretName, clientId: owner.clientId, kid: record.kid },
      },
      false,
    );
    return toMetadata(saved.row);
  }

  /** Delete a secret from the caller's keychain. False when there was none. */
  async remove(name: string): Promise<boolean> {
    await this.refuseLentContext('remove');
    const owner = this.caller();
    const secretName = assertSecretName(name);
    let removed: UserSecretRow | null;
    try {
      removed = (await this.model
        .findOneAndDelete({
          userId: objectId(owner.userId),
          clientId: objectId(owner.clientId),
          name: secretName,
        })
        .lean()) as UserSecretRow | null;
    } catch (error) {
      throw this.toKeychainError(error, 'remove', secretName);
    }

    if (removed) this.log('info', `Removed secret "${secretName}"`, owner);
    await this.audit(
      {
        action: USER_SECRET_AUDIT_ACTIONS.remove,
        eventType: 'delete',
        actorType: 'user',
        user: owner.userId,
        organizationId: owner.clientId,
        resourceId: removed ? String(removed._id) : undefined,
        metadata: { name: secretName, clientId: owner.clientId },
        success: Boolean(removed),
        errorMessage: removed ? undefined : 'NOT_FOUND',
      },
      false,
    );
    return Boolean(removed);
  }

  // -------------------------------------------------------------------------
  // Server-side resolution
  // -------------------------------------------------------------------------

  /**
   * The value of `name` in the keychain of `owner`, for `purpose`.
   *
   * Only for server code holding a capability from `issueUserKeychainCapability`;
   * any other first argument fails with `CAPABILITY_REQUIRED`. Updates the
   * secret's `lastUsedAt` and writes an audit event (without the value) on
   * every call. If the audit event cannot be written, nothing is returned.
   */
  async resolve(capability: UserKeychainCapability, request: IUserSecretResolveRequest): Promise<string> {
    await this.refuseLentContext('resolve');
    if (!isUserKeychainCapability(capability)) {
      this.log('warn', 'Refused a resolve call without a keychain capability');
      await this.audit(
        {
          action: USER_SECRET_AUDIT_ACTIONS.resolve,
          eventType: 'access',
          actorType: 'service',
          success: false,
          errorMessage: 'CAPABILITY_REQUIRED',
        },
        false,
      );
      throw new UserKeychainError(
        'CAPABILITY_REQUIRED',
        'Secrets can only be resolved by server code that holds a keychain capability.',
      );
    }

    const { owner, name, purpose } = this.readResolveRequest(request);
    const auditBase = {
      action: USER_SECRET_AUDIT_ACTIONS.resolve,
      eventType: 'access' as const,
      actorType: 'service' as const,
      actorId: capability.holder,
      user: owner.userId,
      organizationId: owner.clientId,
    };
    const auditMetadata = (extra: Record<string, unknown> = {}) => ({
      name,
      clientId: owner.clientId,
      holder: capability.holder,
      purpose,
      requestedBy: toObjectIdHex(this.context?.user?._id) ?? null,
      ...extra,
    });

    let row: (UserSecretRow & SecretRecord) | null = null;
    try {
      row = (await this.model
        .findOne({ userId: objectId(owner.userId), clientId: objectId(owner.clientId), name })
        .select('+ciphertext +salt')
        .lean()) as (UserSecretRow & SecretRecord) | null;
      if (!row) {
        throw new UserKeychainError('NOT_FOUND', `There is no secret named "${name}" in this keychain.`);
      }

      let value: string;
      try {
        value = await decryptSecret(
          { ciphertext: row.ciphertext, kid: row.kid, salt: row.salt },
          userSecretAad(owner.userId, owner.clientId, name),
          this.keyring(),
        );
      } catch (error) {
        throw this.toKeychainError(error, 'read', name);
      }

      await this.audit(
        { ...auditBase, resourceId: String(row._id), metadata: auditMetadata({ kid: row.kid }) },
        true,
      );

      try {
        await this.model.updateOne({ _id: row._id }, { $set: { lastUsedAt: this.now() } });
      } catch (error) {
        this.log('warn', `Could not record the use of secret "${name}": ${(error as Error)?.message}`, owner);
      }
      return value;
    } catch (error) {
      const failure = this.toKeychainError(error, 'read', name);
      if (failure.code !== 'AUDIT_FAILED') {
        await this.audit(
          {
            ...auditBase,
            resourceId: row ? String(row._id) : undefined,
            metadata: auditMetadata(row ? { kid: row.kid } : {}),
            success: false,
            errorMessage: failure.code,
          },
          false,
        );
      }
      throw failure;
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Throws `APPROVED_STEP` when this instance was built with a lent context,
   * or its context is one (or was derived or copied from one). Called first by
   * every method, so nothing is read or changed. The refusal is audited with
   * the approver, the run and the step; it is refused whether or not the audit
   * event can be written.
   */
  private async refuseLentContext(operation: KeychainOperation): Promise<void> {
    const lent = builtFromLentContext.get(this) || lentContextOf(this.context);
    if (!lent) return;
    this.log('warn', `Refused ${operation}: the context was lent to an approved workflow step`, {
      approverId: lent.approverId,
      requestId: lent.requestId,
      instanceId: lent.instanceId,
      stepId: lent.stepId,
    });
    await this.audit(
      {
        action: USER_SECRET_AUDIT_ACTIONS[operation],
        eventType: operation === 'list' || operation === 'resolve' ? 'access' : operation === 'set' ? 'update' : 'delete',
        actorType: 'user',
        actorId: lent.approverId,
        user: lent.approverId,
        organizationId: lent.clientId ?? undefined,
        clientKey: lent.clientKey,
        metadata: {
          operation,
          refusedBecause: 'approved_step',
          clientId: lent.clientId,
          clientKey: lent.clientKey,
          approvalRequestId: lent.requestId,
          instanceId: lent.instanceId,
          executionId: lent.executionId,
          stepId: lent.stepId,
          stepType: lent.stepType,
        },
        success: false,
        errorMessage: 'APPROVED_STEP',
      },
      false,
      true,
    );
    throw new UserKeychainError(
      'APPROVED_STEP',
      'A workflow step that runs under an approval cannot use the keychain.',
    );
  }

  /** The signed-in user and current client of this service's context. */
  private caller(): IOwnerIds {
    const context = this.context;
    if (!context || isAnonymous(context)) {
      throw new UserKeychainError('UNAUTHENTICATED', 'Sign in to use your keychain.');
    }
    const userId = toObjectIdHex(context.user?._id);
    if (!userId) throw new UserKeychainError('UNAUTHENTICATED', 'Sign in to use your keychain.');
    const clientId = toObjectIdHex(context.partner?._id);
    if (!clientId) {
      throw new UserKeychainError('NO_CLIENT', 'The keychain needs a current client application.');
    }
    return { userId, clientId };
  }

  private readResolveRequest(request: IUserSecretResolveRequest): {
    owner: IOwnerIds;
    name: string;
    purpose: IUserSecretPurpose;
  } {
    const userId = toObjectIdHex(request?.owner?.userId);
    const clientId = toObjectIdHex(request?.owner?.clientId);
    if (!userId || !clientId) {
      throw new UserKeychainError('INVALID_OWNER', 'Resolving a secret needs the owner user id and client id.');
    }
    const name = assertSecretName(request.name);

    const raw = request.purpose as Partial<IUserSecretPurpose> | undefined;
    const isField = (value: unknown) =>
      typeof value === 'string' && value.trim() !== '' && value.length <= MAX_PURPOSE_FIELD_LENGTH;
    if (!raw || typeof raw !== 'object' || !isField(raw.reason)) {
      throw new UserKeychainError(
        'INVALID_PURPOSE',
        `Resolving a secret needs a purpose with a reason of 1-${MAX_PURPOSE_FIELD_LENGTH} characters.`,
      );
    }
    const purpose: IUserSecretPurpose = { reason: (raw.reason as string).trim() };
    for (const field of PURPOSE_ID_FIELDS) {
      const value = raw[field];
      if (value === undefined || value === null) continue;
      if (!isField(value)) {
        throw new UserKeychainError(
          'INVALID_PURPOSE',
          `purpose.${field} must be a string of 1-${MAX_PURPOSE_FIELD_LENGTH} characters.`,
        );
      }
      purpose[field] = value as string;
    }
    return { owner: { userId, clientId }, name, purpose };
  }

  private keyring(): SecretKeyring {
    const { keyring } = this.props;
    if (typeof keyring === 'function') return keyring();
    if (keyring) return keyring;
    return loadSecretKeyring(process.env);
  }

  private now(): Date {
    return this.props.now ? this.props.now() : new Date();
  }

  /** Map any error to a keychain error whose message is safe to show. */
  private toKeychainError(error: unknown, operation: 'store' | 'read' | 'remove', name: string): UserKeychainError {
    if (error instanceof UserKeychainError) return error;
    if (error instanceof SecretCryptoError) {
      const verb = operation === 'store' ? 'stored' : 'read';
      const map: Partial<Record<SecretCryptoError['code'], [UserKeychainErrorCode, string]>> = {
        KEYRING_MISSING: [
          'KEYRING_MISSING',
          `Secrets cannot be ${verb}: no encryption key is configured on this server. ` +
            'An administrator must set REACTORY_SECRET_KEYS.',
        ],
        KEYRING_INVALID: [
          'KEYRING_INVALID',
          `Secrets cannot be ${verb}: the encryption key configuration on this server is invalid. ` +
            'An administrator must correct REACTORY_SECRET_KEYS.',
        ],
        UNKNOWN_KEY_ID: [
          'UNKNOWN_KEY_ID',
          `The secret "${name}" was encrypted with a key that is no longer configured on this server.`,
        ],
        INVALID_PLAINTEXT: ['INVALID_VALUE', 'A secret value must be a non-empty string.'],
      };
      const [code, message] = map[error.code] || [
        'DECRYPT_FAILED',
        `The secret "${name}" could not be decrypted for this owner.`,
      ];
      // secretCrypto messages never contain keys, values or authenticated data.
      this.log('warn', `Secret "${name}" could not be ${verb}: ${error.code} ${error.message}`);
      return new UserKeychainError(code, message);
    }
    this.log('error', `Keychain ${operation} of "${name}" failed: ${(error as Error)?.message ?? String(error)}`);
    return new UserKeychainError('INTERNAL', `The keychain could not ${operation} the secret "${name}".`);
  }

  /**
   * The audit service. `fromContextFirst`: the context's own audit service
   * before one passed in props, so a caller cannot route a refusal's audit
   * event elsewhere by constructing the service with its own writer.
   */
  private resolveAuditService(fromContextFirst = false): IAuditWriter | null {
    const fromContext = (): IAuditWriter | null => {
      try {
        return (this.context?.getService?.(AUDIT_SERVICE_ID) as unknown as IAuditWriter | undefined) || null;
      } catch {
        return null;
      }
    };
    if (fromContextFirst) return fromContext() || this.auditService;
    if (this.auditService) return this.auditService;
    return fromContext();
  }

  /**
   * Write an audit event. Callers never put a value in `params`. When
   * `required`, a failure throws `AUDIT_FAILED`; otherwise it is logged.
   */
  private async audit(
    params: Omit<IAuditLogParams, 'source' | 'resourceType'>,
    required: boolean,
    fromContextFirst = false,
  ): Promise<void> {
    const auditService = this.resolveAuditService(fromContextFirst);
    try {
      if (!auditService) throw new Error('the audit service is not available');
      await auditService.logAuditEvent({
        ...params,
        source: USER_KEYCHAIN_SERVICE_ID,
        resourceType: USER_SECRET_AUDIT_RESOURCE,
        moduleName: 'reactory-core',
      });
    } catch (error) {
      const message = `Audit event ${params.action} not written: ${(error as Error)?.message ?? String(error)}`;
      this.log('error', message);
      if (required) {
        throw new UserKeychainError(
          'AUDIT_FAILED',
          'The secret was not resolved because the access could not be audited.',
        );
      }
    }
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
    try {
      this.context?.log?.(`[UserKeychain] ${message}`, meta || {}, level, USER_KEYCHAIN_SERVICE_ID);
    } catch {
      /* logging must never break the keychain */
    }
  }
}

export default UserKeychainService;
