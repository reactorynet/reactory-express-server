/**
 * How long a step approval request waits for an answer (WP-37): the
 * per-client setting `workflow.approvals.expiry`, read like the program's
 * other client settings (`workflow.definitions.enabled`):
 *
 *     { name: 'workflow.approvals.expiry', data: { days: 7 } }
 *
 * `data` is `{ days }` or `{ hours }` (a number; fractions allowed), or a
 * plain number of days. The period must be between 1 hour and 30 days. A
 * client without the setting, a malformed or out-of-range value, a client
 * that is not found and a lookup that fails all mean the default, 7 days.
 * Out-of-range values are not clamped: they are treated as invalid.
 *
 * The period is read when a request is made; its expiry time is stored on
 * the request, so a later change of the setting does not move it. A value
 * read from the database is kept in this process for 60 seconds.
 */

/** Name of the per-client setting. */
export const STEP_APPROVAL_EXPIRY_SETTING_NAME = 'workflow.approvals.expiry';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The default: 7 days. */
export const DEFAULT_STEP_APPROVAL_EXPIRY_MS = 7 * DAY_MS;
/** The shortest accepted period: 1 hour. */
export const MIN_STEP_APPROVAL_EXPIRY_MS = HOUR_MS;
/** The longest accepted period: 30 days. */
export const MAX_STEP_APPROVAL_EXPIRY_MS = 30 * DAY_MS;

/** How long a client's value is kept in this process. */
export const STEP_APPROVAL_EXPIRY_TTL_MS = 60_000;

/** The period a setting's data asks for, in ms, or null when it is missing or invalid. */
export function expiryMsFromData(data: unknown): number | null {
  let ms: number | null = null;
  if (typeof data === 'number') ms = data * DAY_MS;
  else if (data && typeof data === 'object') {
    const value = data as Record<string, unknown>;
    if (typeof value.days === 'number' && value.hours === undefined) ms = value.days * DAY_MS;
    else if (typeof value.hours === 'number' && value.days === undefined) ms = value.hours * HOUR_MS;
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  if (ms < MIN_STEP_APPROVAL_EXPIRY_MS || ms > MAX_STEP_APPROVAL_EXPIRY_MS) return null;
  return Math.round(ms);
}

/** The period of a client document (a Mongoose document or a plain object), defaulted. */
export function expiryMsOfClient(client: unknown): number {
  const settings = (client as { settings?: unknown } | null | undefined)?.settings;
  if (!Array.isArray(settings)) return DEFAULT_STEP_APPROVAL_EXPIRY_MS;
  const setting = settings.find((entry: any) => entry && entry.name === STEP_APPROVAL_EXPIRY_SETTING_NAME);
  return expiryMsFromData(setting?.data) ?? DEFAULT_STEP_APPROVAL_EXPIRY_MS;
}

/** Answers the period for a client key, in ms. */
export type StepApprovalExpiryLookup = (clientKey: string) => Promise<number>;

let lookupOverride: StepApprovalExpiryLookup | null = null;
const cache = new Map<string, { ms: number; readAt: number }>();

const CONNECTED_STATE = 1;

async function readFromDatabase(clientKey: string): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mongoose = require('mongoose');
  if (mongoose?.connection?.readyState !== CONNECTED_STATE) return DEFAULT_STEP_APPROVAL_EXPIRY_MS;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ReactoryClient = require('@reactory/server-modules/reactory-core/models/ReactoryClient').default;
  const client = await ReactoryClient.findOne({ key: clientKey }).select('key settings').lean().exec();
  return client ? expiryMsOfClient(client) : DEFAULT_STEP_APPROVAL_EXPIRY_MS;
}

/** How long a request made now in this client waits. Never throws. */
export async function stepApprovalExpiryMs(clientKey: string | null | undefined): Promise<number> {
  const key = clientKey ? String(clientKey).trim() : '';
  if (!key) return DEFAULT_STEP_APPROVAL_EXPIRY_MS;
  try {
    if (lookupOverride) {
      const ms = await lookupOverride(key);
      return expiryMsFromData({ hours: ms / HOUR_MS }) ?? DEFAULT_STEP_APPROVAL_EXPIRY_MS;
    }
    const cached = cache.get(key);
    if (cached && Date.now() - cached.readAt < STEP_APPROVAL_EXPIRY_TTL_MS) return cached.ms;
    const ms = await readFromDatabase(key);
    cache.set(key, { ms, readAt: Date.now() });
    return ms;
  } catch {
    return DEFAULT_STEP_APPROVAL_EXPIRY_MS;
  }
}

/** Replace the database read, for tests. `null` restores it. Also empties the cache. */
export function setStepApprovalExpiryLookup(lookup: StepApprovalExpiryLookup | null): void {
  lookupOverride = lookup;
  cache.clear();
}
