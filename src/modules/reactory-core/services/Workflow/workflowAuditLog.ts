/**
 * The workflow audit log (WP-62): what `workflowAuditLog` (GraphQL) and
 * `GET /workflow/audit` (REST) answer.
 *
 * It reads `core.ReactoryAuditService`, limited to:
 *
 * - **the caller's current client**, always. The audit service already reads a
 *   tenant's rows only when the request has a client; this also asks for the
 *   rows written for that client (`organizationId`). A context without a
 *   client gets an empty page: never rows of several clients;
 * - **workflow administrators**: ADMIN or WORKFLOW_ADMIN of the current client,
 *   or a platform role (SYSADMIN, SYSTEM) acting in it. Anyone else is
 *   refused. This is the same circle decision D7 lets see every workflow and
 *   schedule of the client;
 * - **the program's events**: resource types `workflow_definition`,
 *   `workflow_schedule`, `workflow_access`, `workflow_settings`,
 *   `workflow_run` (run history deleted) and `workflow_step_approval`
 *   (step approval requests, WP-37). Keychain
 *   events (`user_secret.*`) are not part of it.
 *
 * Paging: `page` from 1, `limit` from 1 to 100 (default 10), newest first.
 *
 * Filters (all optional, all combined):
 *
 * | Filter                     | Matches                                                                  |
 * | -------------------------- | ------------------------------------------------------------------------ |
 * | `nameSpace` + `workflowName` | events about that workflow (both must be given; one alone is ignored)   |
 * | `action`                   | CREATE, UPDATE, DELETE by event type; ACCESS: reads that were allowed; DENY: refusals |
 * | `resource`                 | WORKFLOW (definitions), SCHEDULE, ACCESS (refusals), CONFIGURATION (the switch), INSTANCE (run history deleted), APPROVAL (step approvals) |
 * | `userId`                   | the user an event is about: the owner, or for a refusal the caller        |
 * | `success`                  | true or false                                                            |
 * | `timestampFrom`, `timestampTo` | when the event was written                                           |
 */
import type Reactory from '@reactorynet/reactory-core';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import type { IWorkflowPrincipal } from '@reactory/server-modules/reactory-core/workflow/access/types';
import { isWorkflowAdminPrincipal } from '@reactory/server-modules/reactory-core/workflow/Scheduler/scheduleOwner';
import { ACCESS_REFUSAL_AUDIT_RESOURCE } from './accessRefusals';
import { STEP_APPROVAL_AUDIT_RESOURCE } from '@reactory/server-modules/reactory-core/workflow/approvals/StepApprovalService';
import type { IAuditFilterInput, IAuditLogEntry, IPaginatedAuditLogs, IPaginationInput } from './types';

/** The resource types the workflow audit log covers. */
export const WORKFLOW_AUDIT_RESOURCE_TYPES: readonly string[] = Object.freeze([
  'workflow_definition',
  'workflow_schedule',
  ACCESS_REFUSAL_AUDIT_RESOURCE,
  'workflow_settings',
  'workflow_run',
  STEP_APPROVAL_AUDIT_RESOURCE,
]);

const RESOURCE_TYPES_BY_FILTER: Readonly<Record<string, readonly string[]>> = Object.freeze({
  WORKFLOW: ['workflow_definition'],
  SCHEDULE: ['workflow_schedule'],
  ACCESS: [ACCESS_REFUSAL_AUDIT_RESOURCE],
  CONFIGURATION: ['workflow_settings'],
  INSTANCE: ['workflow_run'],
  APPROVAL: [STEP_APPROVAL_AUDIT_RESOURCE],
});

const FILTER_BY_RESOURCE_TYPE: Readonly<Record<string, string>> = Object.freeze({
  workflow_definition: 'WORKFLOW',
  workflow_schedule: 'SCHEDULE',
  [ACCESS_REFUSAL_AUDIT_RESOURCE]: 'ACCESS',
  workflow_settings: 'CONFIGURATION',
  workflow_run: 'INSTANCE',
  [STEP_APPROVAL_AUDIT_RESOURCE]: 'APPROVAL',
});

export const WORKFLOW_AUDIT_DEFAULT_LIMIT = 10;
export const WORKFLOW_AUDIT_MAX_LIMIT = 100;

/** What the reader needs of the audit service. */
export interface IWorkflowAuditReader {
  queryAuditLogs(filter: Record<string, unknown>): Promise<{ logs: any[]; total: number }>;
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

const wholeNumber = (value: unknown, minimum: number, maximum: number, fallback: number): number => {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number < minimum) return fallback;
  return Math.min(number, maximum);
};

const parseJson = (value: unknown): Record<string, any> | null => {
  if (!value) return null;
  if (typeof value === 'object') return value as Record<string, any>;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const validDate = (value: unknown): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

/** The audit service query for a filter, or null when the filter can match nothing. */
export function workflowAuditQuery(
  clientId: string,
  filter: IAuditFilterInput | null | undefined,
  page: number,
  limit: number,
): Record<string, unknown> | null {
  const query: Record<string, unknown> = {
    organizationId: clientId,
    resourceType: [...WORKFLOW_AUDIT_RESOURCE_TYPES],
    limit,
    offset: (page - 1) * limit,
    sortBy: 'createdAt',
    sortOrder: 'DESC',
  };

  const resource = text(filter?.resource)?.toUpperCase();
  if (resource) {
    const types = RESOURCE_TYPES_BY_FILTER[resource];
    if (!types) return null;
    query.resourceType = [...types];
  }

  const action = text(filter?.action)?.toUpperCase();
  if (action) {
    switch (action) {
      case 'CREATE': query.eventType = 'create'; break;
      case 'UPDATE': query.eventType = 'update'; break;
      case 'DELETE': query.eventType = 'delete'; break;
      case 'ACCESS': query.eventType = 'access'; query.success = true; break;
      case 'DENY': query.success = false; break;
      // EXECUTE, PAUSE, RESUME, CANCEL and anything else: no such event is written.
      default: return null;
    }
  }

  const nameSpace = text(filter?.nameSpace);
  const workflowName = text(filter?.workflowName);
  if (nameSpace && workflowName) query.resourceId = `${nameSpace}.${workflowName}`;

  const userId = text(filter?.userId);
  if (userId) query.userId = userId;

  if (typeof filter?.success === 'boolean') {
    if (query.success !== undefined && query.success !== filter.success) return null;
    query.success = filter.success;
  }

  const from = validDate(filter?.timestampFrom);
  const to = validDate(filter?.timestampTo);
  if (from) query.startDate = from;
  if (to) query.endDate = to;
  return query;
}

/** The workflow a resource id names: `nameSpace.name`, optionally `@version`. */
const workflowOf = (resourceId: string | null): { nameSpace: string; name: string } | null => {
  if (!resourceId) return null;
  const id = resourceId.split('@')[0];
  const dot = id.indexOf('.');
  if (dot <= 0 || dot === id.length - 1) return null;
  return { nameSpace: id.slice(0, dot), name: id.slice(dot + 1) };
};

const actionOf = (row: any): string => {
  if (row?.success === false) return 'DENY';
  switch (row?.eventType) {
    case 'create': return 'CREATE';
    case 'delete': return 'DELETE';
    case 'access': return 'ACCESS';
    default: return 'UPDATE';
  }
};

/** One audit row as the workflow audit log presents it. */
export function presentWorkflowAuditRow(row: any): IAuditLogEntry {
  const resourceType = text(row?.resourceType) ?? '';
  const resourceId = text(row?.resourceId);
  const metadata = parseJson(row?.metadata) ?? {};
  const resource = FILTER_BY_RESOURCE_TYPE[resourceType] ?? 'WORKFLOW';
  const workflowLike = resourceType === 'workflow_definition'
    || resourceType === STEP_APPROVAL_AUDIT_RESOURCE
    || (resourceType === ACCESS_REFUSAL_AUDIT_RESOURCE && metadata.resourceKind === 'workflow');
  const workflow = workflowLike ? workflowOf(resourceId) : null;
  return {
    id: String(row?.id ?? ''),
    timestamp: row?.createdAt ? new Date(row.createdAt) : new Date(0),
    event: text(row?.action) ?? '',
    workflowName: workflow?.name ?? null,
    workflowNamespace: workflow?.nameSpace ?? null,
    instanceId: resourceType === STEP_APPROVAL_AUDIT_RESOURCE ? text(metadata.instanceId) : null,
    userId: text(row?.actorId) ?? text(row?.user),
    action: actionOf(row),
    resource,
    details: { ...metadata, resourceType, resourceId, subjectUserId: text(row?.user) },
    success: row?.success !== false,
    error: row?.success === false ? { message: text(row?.errorMessage) ?? text(metadata.reason) ?? 'Refused', code: text(metadata.rule) } : null,
    ipAddress: text(row?.ipAddress),
    userAgent: text(row?.userAgent),
  };
}

const emptyPage = (page: number, limit: number): IPaginatedAuditLogs => ({
  entries: [],
  pagination: { page, pages: 0, limit, total: 0 },
});

/**
 * The workflow audit log for the caller. Throws `InsufficientPermissions` for
 * a caller who is not a workflow administrator of the current client.
 */
export async function readWorkflowAuditLog(
  context: Reactory.Server.IReactoryContext,
  principal: IWorkflowPrincipal,
  filter?: IAuditFilterInput,
  pagination?: IPaginationInput,
): Promise<IPaginatedAuditLogs> {
  const page = wholeNumber(pagination?.page, 1, Number.MAX_SAFE_INTEGER, 1);
  const limit = wholeNumber(pagination?.limit, 1, WORKFLOW_AUDIT_MAX_LIMIT, WORKFLOW_AUDIT_DEFAULT_LIMIT);

  if (!principal?.userId || !isWorkflowAdminPrincipal(principal)) {
    throw new InsufficientPermissions('Only workflow administrators of this client read the workflow audit log');
  }
  const clientId = text((context as any)?.partner?._id);
  const clientKey = text((context as any)?.partner?.key);
  if (!clientId || !clientKey) return emptyPage(page, limit);

  const query = workflowAuditQuery(clientId, filter, page, limit);
  if (!query) return emptyPage(page, limit);

  let audit: IWorkflowAuditReader | null = null;
  try {
    audit = (context as any)?.getService?.('core.ReactoryAuditService@1.0.0') ?? null;
  } catch {
    audit = null;
  }
  if (!audit || typeof audit.queryAuditLogs !== 'function') return emptyPage(page, limit);

  const { logs, total } = await audit.queryAuditLogs(query);
  const count = Number(total) || 0;
  return {
    entries: (logs || []).map(presentWorkflowAuditRow),
    pagination: { page, pages: Math.ceil(count / limit), limit, total: count },
  };
}
