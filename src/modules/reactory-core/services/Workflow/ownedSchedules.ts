/**
 * Rules for personal (owned) schedules, as `ReactoryWorkflowService` applies
 * them when a schedule is created or changed through the API.
 *
 * Two kinds of schedule:
 *
 * - **Platform**: a YAML file in the schedules folder, as before. Only workflow
 *   administrators (ADMIN, WORKFLOW_ADMIN of the current client, or a platform
 *   role) create, change, start, stop or delete one. No owner, no limits.
 * - **Personal**: a database schedule owned by its creator, in the creator's
 *   current client. Anyone who holds `schedule` on the workflow may create one.
 *   It always runs as its owner, is visible only to its owner and to workflow
 *   administrators of its client, and is limited unless its owner administers
 *   workflows there (`workflow/Scheduler/scheduleLimits.ts`).
 *
 * A create says which kind it wants with `kind`. Without it, a workflow
 * administrator gets a platform schedule (as before) and everyone else a
 * personal one. The kind of an existing schedule follows from where it lives
 * (`kindOfSchedule`).
 *
 * Secrets: a property value `{ "$secret": "NAME" }` refers to a secret in the
 * owner's keychain. The names are stored on the schedule (`secretRefs`). Each
 * must exist in the owner's keychain, and so must each secret the workflow
 * declares as required, because the run reads those from the owner's keychain
 * too. Only the markers are stored and returned, never values.
 */
import Reactory from '@reactorynet/reactory-core';
import { BadRequestError } from '@reactory/server-core/exceptions';
import { forEachSecretMarker, secretMarkerName } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/secrets/SecretReferences';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlFlowParser';
import UserKeychainService from '@reactory/server-modules/reactory-core/services/Keychain/UserKeychainService';
import {
  SCHEDULE_AUDIT_ACTIONS,
  SCHEDULE_AUDIT_RESOURCE,
  SCHEDULE_AUDIT_SOURCE,
} from '@reactory/server-modules/reactory-core/workflow/Scheduler/scheduleNotices';
import { isDatabaseScheduleId, type IStoredSchedule } from '@reactory/server-modules/reactory-core/workflow/Scheduler/ScheduleStore';
import { scheduleConfigOf } from './scheduleAccess';
import { isSharedFor } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/RunAuthority';

export type ScheduleKind = 'platform' | 'personal';

/** GraphQL enum values for the kind and the store. */
export const SCHEDULE_KIND_VALUES: Readonly<Record<ScheduleKind, string>> = Object.freeze({ platform: 'PLATFORM', personal: 'PERSONAL' });
export const SCHEDULE_SOURCE_VALUES: Readonly<Record<'file' | 'database', string>> = Object.freeze({ file: 'FILE', database: 'DATABASE' });

/** `kind` as a caller may give it (GraphQL enum or lower case). Undefined when absent; throws when unknown. */
export function parseScheduleKind(value: unknown): ScheduleKind | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = String(value).trim().toLowerCase();
  if (text === 'platform' || text === 'personal') return text;
  throw new BadRequestError(`Unknown schedule kind "${String(value)}": use PLATFORM or PERSONAL`);
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Whether a schedule lives in the database: a scheduler entry from that store, or a `db:` id. */
function isDatabaseSchedule(entry: any): boolean {
  const holder = entry && typeof entry === 'object' ? entry : {};
  const config = scheduleConfigOf(entry) ?? {};
  return String(holder.source ?? '').toLowerCase() === 'database' || isDatabaseScheduleId(config.id ?? holder.id);
}

/**
 * The owner of a schedule: only a database schedule has one. A schedule file
 * that happens to carry an `ownerId` field is still a platform schedule.
 */
export function scheduleOwnerId(entry: any): string | null {
  if (!isDatabaseSchedule(entry)) return null;
  const holder = entry && typeof entry === 'object' ? entry : {};
  const config = scheduleConfigOf(entry) ?? {};
  return text(holder.ownerId) ?? text(config.ownerId);
}

/** The kind of a schedule: personal when it is a database schedule with an owner. */
export function kindOfSchedule(entry: any): ScheduleKind {
  return scheduleOwnerId(entry) ? 'personal' : 'platform';
}

/** Whether a schedule has an owner. */
export const isOwnedSchedule = (entry: any): boolean => kindOfSchedule(entry) === 'personal';

/**
 * The workflow a personal schedule names: `nameSpace` and `name` from the
 * input's fields or from its id (`nameSpace.name` or `nameSpace.name@version`,
 * namespace up to the first dot), and a version only when one is given. A
 * schedule without a version runs the newest registered version.
 */
export function personalScheduleTarget(workflow: any): { nameSpace: string; name: string; version?: string } {
  const id = text(workflow?.id);
  let fromId: { nameSpace?: string; name?: string; version?: string } = {};
  if (id) {
    const at = id.lastIndexOf('@');
    const base = at > 0 ? id.slice(0, at) : id;
    const dot = base.indexOf('.');
    fromId = {
      ...(dot > 0 && dot < base.length - 1 ? { nameSpace: base.slice(0, dot), name: base.slice(dot + 1) } : { name: base }),
      ...(at > 0 && at < id.length - 1 ? { version: id.slice(at + 1) } : {}),
    };
  }
  const nameSpace = text(workflow?.nameSpace) ?? fromId.nameSpace ?? null;
  const name = text(workflow?.name) ?? fromId.name ?? null;
  const version = text(workflow?.version) ?? fromId.version ?? undefined;
  if (!nameSpace || !name) {
    throw new BadRequestError('A personal schedule names its workflow by namespace and name (nameSpace.name, optionally @version)');
  }
  return version ? { nameSpace, name, version } : { nameSpace, name };
}

/**
 * The secret names a schedule's properties refer to, sorted and unique.
 * Throws on a malformed marker (`{ "$secret": ... }` with other keys or an
 * invalid name), which the engine would refuse at run time.
 */
export function scheduleSecretNames(properties: unknown): string[] {
  const names = new Set<string>();
  let malformed = 0;
  forEachSecretMarker(properties, (marker) => {
    const name = secretMarkerName(marker);
    if (name) names.add(name);
    else malformed += 1;
  });
  if (malformed > 0) {
    throw new BadRequestError(
      `${malformed} secret reference(s) in the properties are malformed: use { "$secret": "NAME" } with a keychain name and nothing else`,
    );
  }
  return [...names].sort();
}

/**
 * The secrets a registered workflow declares as required (`secrets` in its
 * YAML, `required` not false). Read from the parsed definition the registry
 * holds, else parsed from its file. A code workflow declares none.
 */
export function requiredWorkflowSecrets(workflow: any): string[] {
  let definition: any = workflow?.props;
  if (!Array.isArray(definition?.secrets) && !definition?.steps && typeof workflow?.location === 'string' && /\.ya?ml$/i.test(workflow.location)) {
    try {
      const parsed = new YamlFlowParser({ validateSchema: false }).parseFromFile(workflow.location);
      definition = parsed?.success ? parsed.workflow : definition;
    } catch {
      /* unreadable: no declarations known */
    }
  }
  const declared = Array.isArray(definition?.secrets) ? definition.secrets : [];
  return [...new Set<string>(declared
    .filter((entry: any) => entry && typeof entry.name === 'string' && entry.required !== false)
    .map((entry: any) => entry.name as string))].sort();
}

/**
 * The declared secrets a schedule's owner must hold for the schedule to be
 * saved. On someone else's user-owned workflow the runs are shared, and a
 * shared run never reads a secret the workflow names itself (only the ones
 * the schedule's properties hand over with a `{ "$secret": "NAME" }` marker,
 * which are checked separately), so none is required there. On the owner's
 * own workflow and on platform workflows, the workflow's required secrets.
 */
export function scheduleRequiredSecrets(workflow: any, scheduleOwnerId: string | null | undefined): string[] {
  if (isSharedFor(workflow, scheduleOwnerId)) return [];
  return requiredWorkflowSecrets(workflow);
}

/** Lists the names in a user's keychain for a client. */
export type OwnerSecretNameLookup = (ownerId: string, clientId: string) => Promise<string[]>;

const keychainNames: OwnerSecretNameLookup = async (ownerId, clientId) => {
  // The keychain lists the caller's own secrets; the owner is made the caller of
  // a context used for this one read. Names and metadata only, never values.
  const keychain = new UserKeychainService({}, { user: { _id: ownerId }, partner: { _id: clientId } } as any);
  return (await keychain.list()).map((secret) => secret.name);
};

let ownerSecretNames: OwnerSecretNameLookup = keychainNames;

/** Replace the keychain lookup (tests). */
export function setOwnerSecretNameLookup(lookup: OwnerSecretNameLookup | null): void {
  ownerSecretNames = lookup || keychainNames;
}

/**
 * Throws unless every name the properties refer to, and every secret the
 * workflow requires, is in the owner's keychain for the client. The message
 * lists the missing names; names are not secret.
 */
export async function assertOwnerHasSecrets(
  ownerId: string,
  clientId: string,
  referenced: string[],
  required: string[],
): Promise<void> {
  const wanted = [...new Set([...referenced, ...required])];
  if (wanted.length === 0) return;
  const available = new Set(await ownerSecretNames(ownerId, clientId));
  const missingReferenced = referenced.filter((name) => !available.has(name));
  const missingRequired = required.filter((name) => !available.has(name) && !referenced.includes(name));
  const problems: string[] = [];
  if (missingReferenced.length) problems.push(`the properties refer to secret(s) not in the owner's keychain: ${missingReferenced.join(', ')}`);
  if (missingRequired.length) problems.push(`the workflow requires secret(s) not in the owner's keychain: ${missingRequired.join(', ')}`);
  if (problems.length) throw new BadRequestError(`Schedule not saved: ${problems.join('; ')}`);
}

/** Refuse `runAs` on a schedule changed through the API. */
export function assertNoRunAs(input: any, kind: ScheduleKind): void {
  const runAs = input?.runAs;
  if (runAs === undefined || runAs === null) return;
  throw new BadRequestError(kind === 'personal'
    ? 'A personal schedule always runs as its owner; runAs cannot be set'
    : 'runAs of a platform schedule is set in its schedule file, not through the API');
}

/**
 * What a schedule says about ownership, for the caller: who owns it, whether
 * that is the caller, the secret names its properties use, why the system
 * disabled it, which store it lives in, and its kind. Added to a flattened
 * schedule (fields at the top level). Reads a scheduler entry, a stored
 * schedule, or a schedule already flattened with these fields.
 */
export function ownershipFields(entry: any, callerId: string | null): Record<string, any> {
  const holder = entry && typeof entry === 'object' ? entry : {};
  const config = scheduleConfigOf(entry) ?? {};
  const ownerId = scheduleOwnerId(entry);
  const source: 'file' | 'database' = isDatabaseSchedule(entry) ? 'database' : 'file';
  const names = holder.secretRefs ?? config.secretRefs ?? holder.secretNames ?? [];
  return {
    ownerId,
    isMine: !!ownerId && !!callerId && ownerId === String(callerId),
    secretNames: Array.isArray(names) ? [...names] : [],
    disabledReason: holder.disabledReason ?? config.disabledReason ?? null,
    source: SCHEDULE_SOURCE_VALUES[source],
    kind: SCHEDULE_KIND_VALUES[ownerId ? 'personal' : 'platform'],
  };
}

/** A database schedule from the store, as the scheduler would hold it, for presenting before the scheduler has it. */
export function storedAsEntry(stored: IStoredSchedule, held?: any): any {
  return {
    config: stored.config,
    source: stored.source,
    ownerId: stored.ownerId ?? null,
    clientId: stored.clientId ?? null,
    clientKey: stored.clientKey ?? null,
    secretRefs: [...(stored.secretRefs || [])],
    disabledReason: stored.disabledReason ?? null,
    revision: stored.revision,
    runCount: held?.runCount ?? stored.counters?.runCount ?? 0,
    errorCount: held?.errorCount ?? stored.counters?.errorCount ?? 0,
    lastRun: held?.lastRun ?? stored.counters?.lastRunAt ?? undefined,
    nextRun: held?.nextRun,
    isRunning: held?.isRunning ?? false,
  };
}

/** An audit event for a create, change or delete through the API. Never throws. */
export async function auditScheduleChange(
  context: Reactory.Server.IReactoryContext,
  action: keyof typeof SCHEDULE_AUDIT_ACTIONS,
  details: { scheduleId: string; ownerId?: string | null; clientId?: string | null; kind: ScheduleKind; before?: any; after?: any; changed?: string[] },
): Promise<void> {
  let audit: any = null;
  try {
    audit = context?.getService?.('core.ReactoryAuditService@1.0.0');
  } catch {
    audit = null;
  }
  if (!audit || typeof audit.logAuditEvent !== 'function') return;
  const actorId = text((context as any)?.user?._id);
  try {
    await audit.logAuditEvent({
      action: SCHEDULE_AUDIT_ACTIONS[action],
      source: SCHEDULE_AUDIT_SOURCE,
      actorType: 'user',
      ...(actorId ? { actorId } : {}),
      eventType: action === 'create' ? 'create' : action === 'delete' ? 'delete' : 'update',
      resourceType: SCHEDULE_AUDIT_RESOURCE,
      resourceId: details.scheduleId,
      ...(details.ownerId ? { user: details.ownerId } : {}),
      ...(details.clientId ? { organizationId: details.clientId } : {}),
      success: true,
      metadata: {
        kind: details.kind,
        ownerId: details.ownerId ?? null,
        ...(details.changed ? { changed: details.changed } : {}),
      },
    });
  } catch (error) {
    context?.log?.('Schedule change could not be audited', { error, scheduleId: details.scheduleId }, 'error');
  }
}
