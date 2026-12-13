/**
 * What every workflow run is stamped with when it starts.
 *
 * Every start, YAML or code, records two things in the engine instance data:
 *
 * - `__identity { userId, userEmail, partnerKey }`: who the run belongs to.
 *   The user comes either wholly from a start-time override (a schedule's
 *   `runAs`) or wholly from the start context, never a mix of the two. The
 *   client key is the override's, else the start context's.
 * - `__origin { kind, scheduleId?, parentInstanceId? }`: how it was started.
 * - `__authority { shared, owners, starterSecrets, startedByRun }`: whether
 *   it is a shared run, and whose authority bounds it
 *   (`YamlFlow/execution/RunAuthority.ts`).
 *
 * The engine's `tenantId` is the identity's client key, for both kinds of
 * workflow. Event subscriptions are matched by tenant, so whoever publishes an
 * event to a waiting run must use the same key: the service publishes under the
 * caller's client (the client the run belongs to when the caller started it) or
 * under the instance's own `tenantId`.
 *
 * YAML runs rebuild a Reactory context from `__identity` for every step. Code
 * workflows do not: for them the identity is a record of who started the run,
 * used to decide who may see and control it.
 */
import type Reactory from '@reactorynet/reactory-core';
import type { WorkflowIdentity } from '../YamlFlow/execution/YamlFlowRuntime';
import { resolveIdentityOverride, userIdOf } from '../YamlFlow/execution/WorkflowIdentity';
import logger from '../../../../logging';
import { RUN_AUTHORITY_KEY as AUTHORITY_KEY, type IWorkflowRunAuthority } from '../YamlFlow/execution/RunAuthority';

/** Key of the identity in the engine instance data. */
export const RUN_IDENTITY_KEY = '__identity';

/** Key of the origin in the engine instance data. */
export const RUN_ORIGIN_KEY = '__origin';

/** Key of the authority in the engine instance data. */
export { RUN_AUTHORITY_KEY } from '../YamlFlow/execution/RunAuthority';

/**
 * How a run was started.
 *
 * - `manual`: by a person, through the workflow service (GraphQL, the CLI,
 *   a form action).
 * - `schedule`: by the scheduler.
 * - `workflow`: by another run.
 * - `api`: by a direct call into the runner without a request context, such as
 *   the REST route.
 * - `bus`: by the in-process `startWorkflow` bus event.
 */
export type WorkflowRunOriginKind = 'manual' | 'schedule' | 'workflow' | 'api' | 'bus';

export const WORKFLOW_RUN_ORIGIN_KINDS: readonly WorkflowRunOriginKind[] = Object.freeze([
  'manual',
  'schedule',
  'workflow',
  'api',
  'bus',
] as WorkflowRunOriginKind[]);

export interface IWorkflowRunOrigin {
  kind: WorkflowRunOriginKind;
  /** The schedule that started the run, for `schedule`. */
  scheduleId?: string;
  /** The run that started this one, for `workflow`. */
  parentInstanceId?: string;
}

/** The identity stamped on a run. Every field is optional on runs started before it existed. */
export interface IWorkflowRunIdentity {
  userId?: string;
  userEmail?: string;
  partnerKey?: string;
}

const text = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

/** A well-formed origin, or null. Unknown kinds and stray fields are dropped. */
export function normaliseRunOrigin(origin: unknown): IWorkflowRunOrigin | null {
  if (!isPlainObject(origin)) return null;
  const kind = origin.kind as WorkflowRunOriginKind;
  if (!WORKFLOW_RUN_ORIGIN_KINDS.includes(kind)) return null;
  const result: IWorkflowRunOrigin = { kind };
  const scheduleId = text(origin.scheduleId);
  const parentInstanceId = text(origin.parentInstanceId);
  if (kind === 'schedule' && scheduleId) result.scheduleId = scheduleId;
  if (kind === 'workflow' && parentInstanceId) result.parentInstanceId = parentInstanceId;
  return result;
}

/**
 * The origin of a start. An explicit origin wins. Otherwise:
 * - a start with a request context was made by a person (`manual`);
 * - a start without one whose data names a schedule was made by the scheduler
 *   (it merges `scheduleId` and `scheduledAt` into the start data);
 * - any other start without a context is a direct call into the runner (`api`).
 */
export function resolveRunOrigin(
  explicit: unknown,
  start: { context?: unknown; data?: unknown },
): IWorkflowRunOrigin {
  const given = normaliseRunOrigin(explicit);
  if (given) return given;
  if (start.context) return { kind: 'manual' };
  const data = isPlainObject(start.data) ? start.data : null;
  const scheduleId = data ? text(data.scheduleId) : undefined;
  if (scheduleId && data && data.scheduledAt !== undefined) {
    return { kind: 'schedule', scheduleId };
  }
  return { kind: 'api' };
}

/**
 * The identity of a run, by the rule YAML runs already follow: the user comes
 * wholly from the override when it names one, else from the context; the client
 * key is the override's, else the context's.
 */
export function buildRunIdentity(
  context: Reactory.Server.IReactoryContext | null | undefined,
  override?: WorkflowIdentity | null,
): IWorkflowRunIdentity {
  const overrideNamesUser = !!(override?.userId || override?.userEmail);
  const startUser: any = (context as any)?.user;
  const identity: IWorkflowRunIdentity = {};
  const userId = overrideNamesUser ? text(override?.userId) : userIdOf(startUser);
  const userEmail = overrideNamesUser ? text(override?.userEmail) : text(startUser?.email);
  const partnerKey = text(override?.partnerKey) ?? text((context as any)?.partner?.key);
  if (userId) identity.userId = userId;
  if (userEmail) identity.userEmail = userEmail;
  if (partnerKey) identity.partnerKey = partnerKey;
  return identity;
}

/**
 * A code workflow's start-time override (a schedule's `runAs`), with its email
 * resolved to a user id where that user exists.
 *
 * YAML runs refuse to start when the override names a missing or deleted user,
 * because every step then runs as that user. A code workflow does not run as
 * its identity, so a failed lookup does not stop it: the run keeps the email it
 * was given, and is visible to that address's user and to workflow
 * administrators and operators.
 */
export async function resolveCodeRunOverride(override?: WorkflowIdentity | null): Promise<WorkflowIdentity | undefined> {
  if (!override) return undefined;
  try {
    return await resolveIdentityOverride(override);
  } catch (error) {
    logger.warn(
      `Code workflow start: the run-as user could not be resolved; the run records the email only (${(error as Error)?.message})`,
    );
    return override;
  }
}

/**
 * The engine tenant for a run: its identity's client key. Undefined (the
 * engine's default tenant) when the identity names no client.
 */
export function runTenantId(identity: IWorkflowRunIdentity | null | undefined): string | undefined {
  return text(identity?.partnerKey);
}

/**
 * Start data with the identity and origin added. Returns a copy; the caller's
 * object is not changed. Absent data becomes an object. Data that is not an
 * object (an array or a primitive) cannot carry them and is returned as it is:
 * such a run has no identity, so only workflow administrators and operators
 * see it.
 */
export function stampRunData(
  data: unknown,
  identity: IWorkflowRunIdentity,
  origin: IWorkflowRunOrigin,
  authority?: IWorkflowRunAuthority,
): { data: any; stamped: boolean } {
  const stamp: Record<string, any> = { [RUN_IDENTITY_KEY]: { ...identity }, [RUN_ORIGIN_KEY]: { ...origin } };
  if (authority) stamp[AUTHORITY_KEY] = authority;
  if (data === null || data === undefined) {
    return { data: stamp, stamped: true };
  }
  if (!isPlainObject(data)) return { data, stamped: false };
  // A key of the start data with a stamp's name never survives: the stamp
  // replaces it, and a code run without an authority loses one it was given.
  const copy: Record<string, any> = { ...data };
  delete copy[AUTHORITY_KEY];
  return { data: { ...copy, ...stamp }, stamped: true };
}
