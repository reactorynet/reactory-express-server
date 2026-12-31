/**
 * The per-client switch for user-owned workflows (WP-62).
 *
 * A client turns user-owned workflows on with its setting
 * `workflow.definitions.enabled`, read like the program's other client
 * settings (`workflow.definitions.limits`, `workflow.schedules.limits`,
 * `workflow.restricted.outbound`):
 *
 *     { name: 'workflow.definitions.enabled', data: { enabled: true } }
 *
 * The switch is **off** unless the setting says `enabled: true` (the data
 * `true` on its own is accepted too). A client without the setting, a
 * malformed value, a client that is not found and a lookup that fails all
 * count as off. So deploying the release changes nothing for a client until an
 * operator turns the switch on.
 *
 * While it is off for a client:
 *
 * - the authoring calls (create, save, publish, disable, enable, delete,
 *   sharing) and the definition queries refuse with
 *   `UserWorkflowsNotEnabledError`, whatever roles the caller holds;
 * - `core.WorkflowAccessService` denies every permission on a user-owned
 *   workflow of that client, and on a schedule of one, to everyone, platform
 *   roles included (`policy.ts`, the feature switch rule). Every door reaches
 *   the workflow service, and the service asks the access service, so the
 *   workflow is not listed, cannot be read and cannot be started through
 *   GraphQL, REST, `invoke_workflow` or anything else that uses the service;
 * - the runner refuses to start a user-owned workflow of that client, whatever
 *   called it (`WorkflowRunner.startYamlWorkflow`);
 * - a personal schedule on a user-owned workflow skips its slot and stays
 *   enabled (`Scheduler/firingChecks.ts`), so turning the switch on again
 *   restores it;
 * - runs already in flight finish, and runs stay visible to the run rule
 *   (their starter, workflow administrators and operators of the client), so
 *   they can be watched and cancelled;
 * - nothing is deleted.
 *
 * It does not cover the keychain, or personal schedules on platform workflows.
 *
 * **How fast a change takes effect.** The value of each client is kept in this
 * process for `USER_WORKFLOWS_SWITCH_TTL_MS` (60 seconds) after it was read
 * from the database. A change saved through `SystemService.updateSettings`
 * drops the cached value on the server that saved it, so it applies there at
 * once; every other server follows within 60 seconds.
 */
import { InsufficientPermissions } from '@reactory/server-core/exceptions';

/** Name of the per-client setting. */
export const USER_WORKFLOWS_SETTING_NAME = 'workflow.definitions.enabled';

/** How long a client's value is kept in this process, in milliseconds. */
export const USER_WORKFLOWS_SWITCH_TTL_MS = 60_000;

/** Error code carried by `UserWorkflowsNotEnabledError`. */
export const USER_WORKFLOWS_NOT_ENABLED_CODE = 'USER_WORKFLOWS_NOT_ENABLED';

/** The message every refused authoring call ends with. */
export const USER_WORKFLOWS_NOT_ENABLED_MESSAGE = 'User-owned workflows are not enabled for this client';

/** Refused because the current client has not turned user-owned workflows on. */
export class UserWorkflowsNotEnabledError extends InsufficientPermissions {
  constructor() {
    super(USER_WORKFLOWS_NOT_ENABLED_MESSAGE, { code: USER_WORKFLOWS_NOT_ENABLED_CODE });
  }
}

/** Whether a setting's data turns the switch on: `{ enabled: true }`, or `true`. */
export function userWorkflowsEnabledByData(data: unknown): boolean {
  if (data === true) return true;
  return !!data && typeof data === 'object' && (data as Record<string, unknown>).enabled === true;
}

/**
 * Whether a client document (a Mongoose document or a plain object) turns the
 * switch on. Reads `settings` directly, so it works on lean documents too.
 */
export function userWorkflowsEnabledIn(client: unknown): boolean {
  const settings = (client as { settings?: unknown } | null | undefined)?.settings;
  if (!Array.isArray(settings)) return false;
  const setting = settings.find((entry: any) => entry && entry.name === USER_WORKFLOWS_SETTING_NAME);
  return userWorkflowsEnabledByData(setting?.data);
}

/** Answers whether user-owned workflows are on for a client, named by its key or id. */
export type UserWorkflowsSwitchLookup = (client: string) => Promise<boolean>;

interface ICachedValue {
  enabled: boolean;
  readAt: number;
}

const cache = new Map<string, ICachedValue>();

let lookupOverride: UserWorkflowsSwitchLookup | null = null;

/** Reads one client document; null when there is none or it cannot be read. */
export type UserWorkflowsClientReader = (client: string) => Promise<{ key?: unknown; _id?: unknown; settings?: unknown } | null>;

let readerOverride: UserWorkflowsClientReader | null = null;

let clock: () => number = () => Date.now();

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

const CONNECTED_STATE = 1;

/**
 * Reads the client from the database: by key, or by id when the reference is
 * an ObjectId. Answers null when the database is not connected (so nothing
 * waits on a buffered query), when there is no such client, or on error.
 */
async function readClientFromDatabase(client: string): Promise<{ key?: unknown; _id?: unknown; settings?: unknown } | null> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mongoose = require('mongoose');
  if (mongoose?.connection?.readyState !== CONNECTED_STATE) return null;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ReactoryClient = require('@reactory/server-modules/reactory-core/models/ReactoryClient').default;
  const or: Record<string, unknown>[] = [{ key: client }];
  if (/^[0-9a-f]{24}$/i.test(client)) or.push({ _id: new mongoose.Types.ObjectId(client) });
  return ReactoryClient.findOne({ $or: or }).select('_id key settings').lean().exec();
}

/**
 * Whether user-owned workflows are on for the client with this key or id.
 * Never throws: anything that cannot be read is off. A value read from the
 * database is kept for `USER_WORKFLOWS_SWITCH_TTL_MS`; a failed read is not
 * kept, so the next call tries again.
 */
export async function isUserWorkflowsEnabled(client: unknown): Promise<boolean> {
  const reference = text(client);
  if (!reference) return false;
  if (lookupOverride) {
    try {
      return (await lookupOverride(reference)) === true;
    } catch {
      return false;
    }
  }

  const cached = cache.get(reference);
  if (cached && clock() - cached.readAt < USER_WORKFLOWS_SWITCH_TTL_MS) return cached.enabled;

  let document: { key?: unknown; _id?: unknown; settings?: unknown } | null;
  try {
    document = await (readerOverride ?? readClientFromDatabase)(reference);
  } catch {
    return false;
  }
  if (!document) return false;
  const value: ICachedValue = { enabled: userWorkflowsEnabledIn(document), readAt: clock() };
  cache.set(reference, value);
  const key = text(document.key);
  const id = text(document._id);
  if (key) cache.set(key, value);
  if (id) cache.set(id, value);
  return value.enabled;
}

/**
 * Drops the cached value of a client (by id, key or both), or of every client.
 * The next check reads it again.
 */
export function forgetUserWorkflowsSwitch(client?: { id?: unknown; key?: unknown }): void {
  if (!client) {
    cache.clear();
    return;
  }
  [text(client.id), text(client.key)].forEach((reference) => {
    if (reference) cache.delete(reference);
  });
}

/**
 * Replaces the database read, for tests. `null` restores it. Also empties the
 * cache, so a test never sees another test's values.
 */
export function setUserWorkflowsSwitchLookup(lookup: UserWorkflowsSwitchLookup | null): void {
  lookupOverride = lookup;
  cache.clear();
}

/**
 * Replaces the database read beneath the cache, for tests of the cache.
 * `null` restores it. Also empties the cache.
 */
export function setUserWorkflowsClientReader(reader: UserWorkflowsClientReader | null): void {
  readerOverride = reader;
  cache.clear();
}

/** Replaces the clock of the cache, for tests. `null` restores it. */
export function setUserWorkflowsSwitchClock(now: (() => number) | null): void {
  clock = now ?? (() => Date.now());
}

/**
 * A lookup over client objects that carry `settings`, for tests: each client
 * is found by its `key` or its `_id`.
 */
export function userWorkflowsSwitchFromClients(clients: Array<{ _id?: unknown; key?: unknown; settings?: unknown }>): UserWorkflowsSwitchLookup {
  return async (reference) => {
    const client = clients.find((candidate) => text(candidate?.key) === reference || text(candidate?._id) === reference);
    return client ? userWorkflowsEnabledIn(client) : false;
  };
}

/**
 * Throws `UserWorkflowsNotEnabledError` unless user-owned workflows are on for
 * the context's current client.
 */
export async function assertUserWorkflowsEnabled(context: { partner?: { key?: unknown; _id?: unknown } | null } | null | undefined): Promise<void> {
  const partner = context?.partner;
  const reference = text(partner?.key) ?? text(partner?._id);
  if (!reference || !(await isUserWorkflowsEnabled(reference))) throw new UserWorkflowsNotEnabledError();
}

/** The setting as it turns the switch on, for configuration files and tests. */
export const USER_WORKFLOWS_ON_SETTING = Object.freeze({ name: USER_WORKFLOWS_SETTING_NAME, data: Object.freeze({ enabled: true }) });

/** Audit action written when a client's switch changes. */
export const USER_WORKFLOWS_SWITCH_AUDIT_ACTION = 'workflow_settings.user_workflows';
export const USER_WORKFLOWS_SWITCH_AUDIT_RESOURCE = 'workflow_settings';

/**
 * Called after a client's settings were saved: drops the cached value of that
 * client on this server, and when the switch changed, writes an audit event
 * (`workflow_settings.user_workflows`, resource type `workflow_settings`,
 * resource id the setting's name, `organizationId` the client, metadata
 * `{ setting, clientKey, enabled, previous }`). Never throws.
 */
export async function recordUserWorkflowsSwitchChange(
  context: any,
  client: { id?: unknown; key?: unknown },
  before: unknown,
  after: unknown,
): Promise<void> {
  forgetUserWorkflowsSwitch(client);
  const previous = userWorkflowsEnabledIn(before);
  const enabled = userWorkflowsEnabledIn(after);
  if (previous === enabled) return;
  let audit: any = null;
  try {
    audit = context?.getService?.('core.ReactoryAuditService@1.0.0');
  } catch {
    audit = null;
  }
  if (!audit || typeof audit.logAuditEvent !== 'function') return;
  const actorId = text(context?.user?._id);
  const clientId = text(client?.id);
  try {
    await audit.logAuditEvent({
      action: USER_WORKFLOWS_SWITCH_AUDIT_ACTION,
      source: 'core.SystemService',
      actorType: 'admin',
      ...(actorId ? { actorId } : {}),
      eventType: 'update',
      resourceType: USER_WORKFLOWS_SWITCH_AUDIT_RESOURCE,
      resourceId: USER_WORKFLOWS_SETTING_NAME,
      ...(clientId ? { organizationId: clientId } : {}),
      success: true,
      metadata: { setting: USER_WORKFLOWS_SETTING_NAME, clientKey: text(client?.key), enabled, previous },
    });
  } catch (error) {
    try {
      context?.log?.('A change of the user-owned workflows switch could not be audited', { error, clientId }, 'error');
    } catch {
      /* logging must not break a settings save */
    }
  }
}
