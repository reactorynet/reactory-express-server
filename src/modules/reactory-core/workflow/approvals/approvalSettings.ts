/**
 * The per-client settings of step approval (WP-37), read like the program's
 * other client settings (`workflow.definitions.enabled`). A client that is
 * not found, a lookup that fails, and a missing, malformed or out-of-range
 * value all mean the default; out-of-range values are not clamped. A client's
 * settings read from the database are kept in this process for 60 seconds.
 *
 * `workflow.approvals.expiry`: how long a request waits for an answer.
 *
 *     { name: 'workflow.approvals.expiry', data: { days: 7 } }
 *
 * `data` is `{ days }` or `{ hours }` (a number; fractions allowed), or a
 * plain number of days, from 1 hour to 30 days; default 7 days. It is read
 * when a request is made, and the expiry time is stored on the request.
 *
 * `workflow.approvals.limits`: how many requests one run may have open.
 *
 *     { name: 'workflow.approvals.limits', data: { openRequestsPerRun: 10 } }
 *
 * A whole number from 1 to 100; default 10. An execution that would go over
 * it makes no request, task or notification: it waits until one of the run's
 * requests is answered, expires or is closed, and is looked at again then.
 */

/** Name of the expiry setting. */
export const STEP_APPROVAL_EXPIRY_SETTING_NAME = 'workflow.approvals.expiry';
/** Name of the limits setting. */
export const STEP_APPROVAL_LIMITS_SETTING_NAME = 'workflow.approvals.limits';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The default expiry: 7 days. */
export const DEFAULT_STEP_APPROVAL_EXPIRY_MS = 7 * DAY_MS;
/** The shortest accepted expiry: 1 hour. */
export const MIN_STEP_APPROVAL_EXPIRY_MS = HOUR_MS;
/** The longest accepted expiry: 30 days. */
export const MAX_STEP_APPROVAL_EXPIRY_MS = 30 * DAY_MS;

/** The default number of open requests per run. */
export const DEFAULT_OPEN_REQUESTS_PER_RUN = 10;
/** The highest accepted number of open requests per run. */
export const MAX_OPEN_REQUESTS_PER_RUN = 100;

/** How long a client's settings are kept in this process. */
export const STEP_APPROVAL_SETTINGS_TTL_MS = 60_000;

const settingData = (client: unknown, name: string): unknown => {
  const settings = (client as { settings?: unknown } | null | undefined)?.settings;
  if (!Array.isArray(settings)) return undefined;
  return settings.find((entry: any) => entry && entry.name === name)?.data;
};

/** The expiry a setting's data asks for, in ms, or null when it is missing or invalid. */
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

/** The expiry of a client document (a Mongoose document or a plain object), defaulted. */
export function expiryMsOfClient(client: unknown): number {
  return expiryMsFromData(settingData(client, STEP_APPROVAL_EXPIRY_SETTING_NAME)) ?? DEFAULT_STEP_APPROVAL_EXPIRY_MS;
}

/** The open-request limit a setting's data asks for, or null when it is missing or invalid. */
export function openRequestLimitFromData(data: unknown): number | null {
  const value = data && typeof data === 'object' ? (data as Record<string, unknown>).openRequestsPerRun : undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 1 && value <= MAX_OPEN_REQUESTS_PER_RUN ? value : null;
}

/** The open-request limit of a client document, defaulted. */
export function openRequestLimitOfClient(client: unknown): number {
  return openRequestLimitFromData(settingData(client, STEP_APPROVAL_LIMITS_SETTING_NAME)) ?? DEFAULT_OPEN_REQUESTS_PER_RUN;
}

/** Answers the expiry for a client key, in ms (tests). */
export type StepApprovalExpiryLookup = (clientKey: string) => Promise<number>;
/** Answers the open-request limit for a client key (tests). */
export type StepApprovalLimitLookup = (clientKey: string) => Promise<number>;

let expiryOverride: StepApprovalExpiryLookup | null = null;
let limitOverride: StepApprovalLimitLookup | null = null;
const cache = new Map<string, { client: unknown; readAt: number }>();

const CONNECTED_STATE = 1;

async function readClient(clientKey: string): Promise<unknown> {
  const cached = cache.get(clientKey);
  if (cached && Date.now() - cached.readAt < STEP_APPROVAL_SETTINGS_TTL_MS) return cached.client;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mongoose = require('mongoose');
  if (mongoose?.connection?.readyState !== CONNECTED_STATE) return null;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ReactoryClient = require('@reactory/server-modules/reactory-core/models/ReactoryClient').default;
  const client = await ReactoryClient.findOne({ key: clientKey }).select('key settings').lean().exec();
  cache.set(clientKey, { client, readAt: Date.now() });
  return client;
}

const keyOf = (clientKey: string | null | undefined): string => (clientKey ? String(clientKey).trim() : '');

/** How long a request made now in this client waits. Never throws. */
export async function stepApprovalExpiryMs(clientKey: string | null | undefined): Promise<number> {
  const key = keyOf(clientKey);
  if (!key) return DEFAULT_STEP_APPROVAL_EXPIRY_MS;
  try {
    if (expiryOverride) return expiryMsFromData({ hours: (await expiryOverride(key)) / HOUR_MS }) ?? DEFAULT_STEP_APPROVAL_EXPIRY_MS;
    return expiryMsOfClient(await readClient(key));
  } catch {
    return DEFAULT_STEP_APPROVAL_EXPIRY_MS;
  }
}

/** How many requests one run of this client may have open. Never throws. */
export async function stepApprovalOpenRequestLimit(clientKey: string | null | undefined): Promise<number> {
  const key = keyOf(clientKey);
  if (!key) return DEFAULT_OPEN_REQUESTS_PER_RUN;
  try {
    if (limitOverride) return openRequestLimitFromData({ openRequestsPerRun: await limitOverride(key) }) ?? DEFAULT_OPEN_REQUESTS_PER_RUN;
    return openRequestLimitOfClient(await readClient(key));
  } catch {
    return DEFAULT_OPEN_REQUESTS_PER_RUN;
  }
}

/** Replace the expiry read, for tests. `null` restores it. Also empties the cache. */
export function setStepApprovalExpiryLookup(lookup: StepApprovalExpiryLookup | null): void {
  expiryOverride = lookup;
  cache.clear();
}

/** Replace the limit read, for tests. `null` restores it. Also empties the cache. */
export function setStepApprovalLimitLookup(lookup: StepApprovalLimitLookup | null): void {
  limitOverride = lookup;
  cache.clear();
}
