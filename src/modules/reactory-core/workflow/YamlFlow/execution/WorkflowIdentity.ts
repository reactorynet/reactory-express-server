/**
 * Workflow identity resolution — the user and Reactory client a YAML workflow
 * step runs as.
 *
 * Every engine-run YAML step rebuilds its Reactory context from the
 * serializable `__identity` carried in the instance data (see YamlFlowRuntime).
 * This module turns that identity into real documents, and refuses identities
 * that no longer name a usable principal:
 *
 *  - the user is loaded by `userId` when the identity carries one. Instances
 *    persisted before `userId` was stamped carry only `userEmail`, so those fall
 *    back to an email lookup. An id that no longer resolves is NOT retried by
 *    email: an account deleted and re-created under the same address is a
 *    different principal and must not inherit the old one's runs;
 *  - a missing user, or one with `deleted === true`, is rejected;
 *  - a supplied client key must resolve to a Reactory client.
 *
 * Every refusal is a `WorkflowIdentityError`. Callers must never substitute the
 * system context for a failed identity: that fail-open is exactly what this
 * module exists to remove.
 *
 * The lookups go through a small loader seam so tests can drive them without a
 * database. Production loaders require the mongoose models lazily, for the same
 * reason YamlFlowRuntime requires the context factory lazily: the YAML bridge
 * must not pull the whole app module graph in at import time.
 *
 * Each lazy `require` names its module with a string literal. The build's
 * module alias plugin rewrites the `@reactory/...` prefix in literal
 * specifiers only, so a specifier held in a variable would stay unresolved
 * wherever nothing maps the alias at run time.
 */

import type Reactory from '@reactorynet/reactory-core';
import type { WorkflowIdentity } from './YamlFlowRuntime';
import {
  TERMINATION_KEY,
  TerminationReasonCode,
  ensureMetaContainer,
  truncateReasonMessage,
} from '../../termination/TerminationReason';

/** Why an identity could not be turned into a context. */
export type WorkflowIdentityErrorCode =
  /** The identity names a user (by id, or by email for older instances) that does not exist. */
  | 'USER_NOT_FOUND'
  /** The user exists but is marked `deleted`. */
  | 'USER_DELETED'
  /** The identity's client key does not resolve to a Reactory client. */
  | 'CLIENT_NOT_FOUND'
  /** A lookup or the context factory threw (database unavailable, etc.). May be transient. */
  | 'LOOKUP_FAILED';

const RETRYABLE_CODES: ReadonlyArray<WorkflowIdentityErrorCode> = ['LOOKUP_FAILED'];

/**
 * Raised when a workflow identity cannot be resolved. A step that receives one
 * must fail; it must never continue under another identity.
 */
export class WorkflowIdentityError extends Error {
  public readonly code: WorkflowIdentityErrorCode;

  /**
   * True when the failure may be transient (a lookup threw rather than answered
   * "no such user"). The step body retries those under the step's retry policy
   * and terminates the run immediately for the rest.
   */
  public readonly retryable: boolean;

  /** The identity that failed, copied so later mutation of instance data cannot change it. */
  public readonly identity: WorkflowIdentity;

  /** The underlying error for LOOKUP_FAILED, when there is one. */
  public readonly lookupError?: unknown;

  constructor(
    code: WorkflowIdentityErrorCode,
    message: string,
    identity?: WorkflowIdentity,
    lookupError?: unknown,
  ) {
    super(message);
    this.name = 'WorkflowIdentityError';
    this.code = code;
    this.retryable = RETRYABLE_CODES.indexOf(code) !== -1;
    this.identity = {
      userId: identity?.userId,
      userEmail: identity?.userEmail,
      partnerKey: identity?.partnerKey,
    };
    this.lookupError = lookupError;
    Object.setPrototypeOf(this, WorkflowIdentityError.prototype);
  }
}

/**
 * Type guard that also recognises an error created by another copy of this
 * module (jest module registries, a second bundle), where `instanceof` fails.
 */
export function isWorkflowIdentityError(error: unknown): error is WorkflowIdentityError {
  if (error instanceof WorkflowIdentityError) return true;
  return (
    !!error &&
    typeof error === 'object' &&
    (error as any).name === 'WorkflowIdentityError' &&
    typeof (error as any).code === 'string'
  );
}

/** True when the identity names a user or a client, i.e. it is not empty. */
export function hasWorkflowIdentity(identity?: WorkflowIdentity | null): boolean {
  return !!(identity?.userId || identity?.userEmail || identity?.partnerKey);
}

/** True when the identity names a user (by id or email). */
export function namesWorkflowUser(identity?: WorkflowIdentity | null): boolean {
  return !!(identity?.userId || identity?.userEmail);
}

/** The string id of a user document or plain user object, if it has one. */
export function userIdOf(user: any): string | undefined {
  const raw = user?._id ?? user?.id;
  if (raw === undefined || raw === null || raw === '') return undefined;
  return String(raw);
}

/** Human-readable name for the user an identity points at, for error messages. */
function describeUser(identity: WorkflowIdentity): string {
  if (identity.userId && identity.userEmail) return `user ${identity.userId} (${identity.userEmail})`;
  if (identity.userId) return `user ${identity.userId}`;
  return `user with email ${identity.userEmail}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Lookups used to resolve an identity. Replaceable in tests. */
export interface WorkflowIdentityLoaders {
  findUserById(id: string): Promise<Reactory.Models.IUserDocument | null>;
  findUserByEmail(email: string): Promise<Reactory.Models.IUserDocument | null>;
  findClientByKey(key: string): Promise<Reactory.Models.IReactoryClientDocument | null>;
}

function defaultExport(mod: any): any {
  return mod?.default || mod;
}

/* eslint-disable global-require, @typescript-eslint/no-var-requires */
function mongooseModule(): any {
  return defaultExport(require('mongoose'));
}

function userModel(): any {
  return defaultExport(require('@reactory/server-modules/reactory-core/models/User'));
}

function reactoryClientModel(): any {
  return defaultExport(require('@reactory/server-modules/reactory-core/models/ReactoryClient'));
}
/* eslint-enable global-require, @typescript-eslint/no-var-requires */

const defaultLoaders: WorkflowIdentityLoaders = {
  async findUserById(id: string) {
    // A malformed id cannot name a user; findById would throw a CastError and
    // turn "no such user" into a retryable lookup failure.
    if (!mongooseModule().isValidObjectId(id)) return null;
    return (await userModel().findById(id).exec()) as Reactory.Models.IUserDocument | null;
  },
  async findUserByEmail(email: string) {
    return (await userModel().findOne({ email }).exec()) as Reactory.Models.IUserDocument | null;
  },
  async findClientByKey(key: string) {
    return (await reactoryClientModel().findOne({ key }).exec()) as Reactory.Models.IReactoryClientDocument | null;
  },
};

let loaders: WorkflowIdentityLoaders = defaultLoaders;

/** Test seam: replace some or all of the identity lookups. */
export function setWorkflowIdentityLoaders(overrides: Partial<WorkflowIdentityLoaders>): void {
  loaders = { ...defaultLoaders, ...overrides };
}

/** Test seam: restore the database-backed lookups. */
export function resetWorkflowIdentityLoaders(): void {
  loaders = defaultLoaders;
}

/**
 * Load the user an identity names and check it may run work.
 *
 * By `userId` when present; by `userEmail` only for identities that carry no id.
 * Throws `WorkflowIdentityError` when the user is missing or deleted, or when the
 * lookup itself fails.
 */
export async function resolveWorkflowUser(
  identity: WorkflowIdentity,
): Promise<Reactory.Models.IUserDocument> {
  if (!namesWorkflowUser(identity)) {
    throw new WorkflowIdentityError(
      'USER_NOT_FOUND',
      'Workflow identity cannot be resolved: it names no user',
      identity,
    );
  }

  let user: Reactory.Models.IUserDocument | null;
  try {
    user = identity.userId
      ? await loaders.findUserById(String(identity.userId))
      : await loaders.findUserByEmail(String(identity.userEmail));
  } catch (error) {
    throw new WorkflowIdentityError(
      'LOOKUP_FAILED',
      `Workflow identity lookup failed for ${describeUser(identity)}: ${errorMessage(error)}`,
      identity,
      error,
    );
  }

  if (!user) {
    throw new WorkflowIdentityError(
      'USER_NOT_FOUND',
      `Workflow identity cannot be resolved: ${describeUser(identity)} does not exist`,
      identity,
    );
  }

  if ((user as any).deleted === true) {
    throw new WorkflowIdentityError(
      'USER_DELETED',
      `Workflow identity cannot be resolved: ${describeUser(identity)} is deleted`,
      identity,
    );
  }

  return user;
}

/**
 * Load the Reactory client an identity's key names. Throws `WorkflowIdentityError`
 * when the key does not resolve or the lookup fails.
 */
export async function resolveWorkflowClient(
  partnerKey: string,
  identity?: WorkflowIdentity,
): Promise<Reactory.Models.IReactoryClientDocument> {
  let client: Reactory.Models.IReactoryClientDocument | null;
  try {
    client = await loaders.findClientByKey(partnerKey);
  } catch (error) {
    throw new WorkflowIdentityError(
      'LOOKUP_FAILED',
      `Workflow identity lookup failed for reactory client "${partnerKey}": ${errorMessage(error)}`,
      identity,
      error,
    );
  }

  if (!client) {
    throw new WorkflowIdentityError(
      'CLIENT_NOT_FOUND',
      `Workflow identity cannot be resolved: reactory client "${partnerKey}" does not exist`,
      identity,
    );
  }

  return client;
}

/**
 * Resolve a start-time identity override (a schedule's `runAs`) once, before the
 * instance is created, so the stamped identity carries the user's id.
 *
 * - No override, or an override that names no user: returned unchanged.
 * - An override that already carries `userId`: trusted here; each step still
 *   checks it.
 * - An email-only override: the email is resolved to a user, which must exist
 *   and not be deleted. A failure throws `WorkflowIdentityError`, so the start is
 *   refused and no instance is created.
 */
export async function resolveIdentityOverride(
  override?: WorkflowIdentity,
): Promise<WorkflowIdentity | undefined> {
  if (!override) return override;
  if (override.userId || !override.userEmail) return { ...override };
  const user = await resolveWorkflowUser({ userEmail: override.userEmail, partnerKey: override.partnerKey });
  return { ...override, userId: userIdOf(user) };
}

/** workflow-es `WorkflowStatus.Terminated`. A literal so tests that mock the engine still work. */
const ENGINE_STATUS_TERMINATED = 3;

/**
 * Record a failed identity on the running step and its engine instance, and
 * return the error the step body must throw.
 *
 * Every failure is written to the instance log and to `data.__errors`. Then:
 *
 *  - a definitive failure (missing or deleted user, unknown client) TERMINATES
 *    the instance: a termination reason is written into `data.__reactory` and the
 *    status set to Terminated, on the instance object the engine persists right
 *    after the step, so it costs no extra write. The engine still marks the
 *    pointer Failed when the error is thrown, but it only re-queues Runnable
 *    instances, so the step is not retried. The step body keeps the engine from
 *    dead-lettering that throw (see TerminatedByStep.ts);
 *  - a lookup failure (`retryable`) leaves the status alone. The step body
 *    retries it under the step's retry policy (see RetryPolicy.ts), and the
 *    final failure dead-letters the run.
 *
 * In neither case does the step run, and in neither case under another identity.
 */
export function failStepForIdentity(args: {
  /** The engine workflow instance (`StepExecutionContext.workflow`). */
  instance: any;
  /** The instance's YAML workflow data. */
  data: { __errors?: Array<{ stepId: string; message: string }> };
  step: { id: string; type?: string };
  error: unknown;
  logger: { error: (message: string, meta?: any) => void };
  now?: Date;
}): Error {
  const { instance, data, step, logger } = args;
  const now = args.now || new Date();
  const error: Error =
    args.error instanceof Error ? args.error : new Error(String(args.error));
  const identityError = isWorkflowIdentityError(error) ? error : null;
  // Anything that is not a definitive identity refusal is treated as transient.
  const terminate = !!identityError && !identityError.retryable;

  data.__errors = data.__errors || [];
  data.__errors.push({ stepId: step.id, message: error.message });

  const label = `Step "${step.id}"${step.type ? ` (${step.type})` : ''}`;
  logger.error(
    terminate
      ? `${label} cannot run: ${error.message}. The workflow run is terminated.`
      : `${label} cannot run: ${error.message}. The engine may retry the step.`,
    { code: identityError?.code || 'UNEXPECTED', retryable: !terminate },
  );

  if (terminate && instance && typeof instance === 'object') {
    const meta = ensureMetaContainer(instance.data);
    if (meta) {
      meta[TERMINATION_KEY] = {
        // No dedicated code exists for this, and adding one changes the GraphQL
        // enum. The platform refused to run the instance, which is the
        // "cancelled by the platform" case; the message carries the detail.
        code: TerminationReasonCode.CANCELLED,
        message: truncateReasonMessage(`${label} cannot run: ${error.message}`),
        time: now.toISOString(),
        source: 'step',
      };
    }
    instance.status = ENGINE_STATUS_TERMINATED;
    if (!instance.completeTime) instance.completeTime = now;
  }

  return error;
}
