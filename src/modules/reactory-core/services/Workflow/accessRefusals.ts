/**
 * Audit events for refused access to workflows and schedules (WP-62).
 *
 * When a caller is refused a start, a read by id, a change or a schedule on a
 * workflow, or a change to a schedule, the workflow service writes one event
 * per refused call through `core.ReactoryAuditService`:
 *
 * | Field            | Value                                                                  |
 * | ---------------- | ---------------------------------------------------------------------- |
 * | `action`         | `workflow_access.denied`                                               |
 * | `resourceType`   | `workflow_access`                                                      |
 * | `resourceId`     | the workflow (`nameSpace.name`; the version, if any, is in `metadata`) or the schedule id |
 * | `eventType`      | `access`; `success` is false                                           |
 * | `user`, `actorId`| the caller                                                             |
 * | `organizationId` | the caller's current client (written in that client)                   |
 * | `metadata`       | `{ operation, permission, resourceKind, version?, rule, reason }`      |
 *
 * Lists are not audited: an item filtered out of a list writes nothing.
 *
 * What the event says is limited to what a reader of the log may otherwise see.
 * The workflow audit log is readable only by workflow administrators of the
 * client and by platform roles acting in it (`workflowAuditLog`), and decision
 * D7 already lets them see every workflow and schedule of their client. A
 * refusal because the workflow or schedule belongs to **another** client is
 * therefore not recorded at all: to the caller it looks like an unknown item,
 * and the log of the caller's client must not say otherwise. Nothing from the
 * workflow itself (its definition, sharing, inputs or schedule properties) is
 * written, only its id and the rule that refused.
 *
 * Writing the event never throws and never changes the answer to the caller.
 */
import type Reactory from '@reactorynet/reactory-core';
import type {
  IWorkflowAccessDecision,
  WorkflowAccessResource,
  WorkflowPermission,
} from '@reactory/server-modules/reactory-core/workflow/access/types';

export const ACCESS_REFUSAL_AUDIT_ACTION = 'workflow_access.denied';
export const ACCESS_REFUSAL_AUDIT_RESOURCE = 'workflow_access';
export const ACCESS_REFUSAL_AUDIT_SOURCE = 'core.ReactoryWorkflowService';

/** What the caller was doing when refused. */
export type AccessRefusalOperation =
  | 'start'
  | 'read'
  | 'read_source'
  | 'change'
  | 'schedule'
  | 'change_schedule';

export interface IAccessRefusal {
  operation: AccessRefusalOperation;
  permission: WorkflowPermission;
  resource: WorkflowAccessResource;
  decision: Pick<IWorkflowAccessDecision, 'allowed' | 'rule' | 'reason'>;
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Whether a refusal is recorded: refused, and not because the item belongs to another client. */
export const isRecordedRefusal = (decision: Pick<IWorkflowAccessDecision, 'allowed' | 'rule'> | null | undefined): boolean =>
  !!decision && decision.allowed === false && decision.rule !== 'client-boundary';

/** The audit event for a refusal, or null when it is not recorded. */
export function accessRefusalEvent(
  context: Reactory.Server.IReactoryContext | null | undefined,
  refusal: IAccessRefusal,
): Record<string, unknown> | null {
  if (!isRecordedRefusal(refusal?.decision)) return null;
  const actorId = text((context as any)?.user?._id);
  const clientId = text((context as any)?.partner?._id);
  // A workflow is recorded as `nameSpace.name`, like definition events, with
  // the version in the metadata, so one filter finds both.
  const fullId = text((refusal.resource as { id?: unknown })?.id);
  const at = refusal.resource?.kind === 'workflow' && fullId ? fullId.indexOf('@') : -1;
  const resourceId = at > 0 ? (fullId as string).slice(0, at) : fullId;
  const version = at > 0 ? (fullId as string).slice(at + 1) : null;
  return {
    action: ACCESS_REFUSAL_AUDIT_ACTION,
    source: ACCESS_REFUSAL_AUDIT_SOURCE,
    actorType: 'user',
    ...(actorId ? { actorId, user: actorId } : {}),
    eventType: 'access',
    resourceType: ACCESS_REFUSAL_AUDIT_RESOURCE,
    ...(resourceId ? { resourceId } : {}),
    ...(clientId ? { organizationId: clientId } : {}),
    success: false,
    errorMessage: refusal.decision.reason,
    metadata: {
      operation: refusal.operation,
      permission: refusal.permission,
      resourceKind: refusal.resource?.kind ?? null,
      ...(version ? { version } : {}),
      rule: refusal.decision.rule,
      reason: refusal.decision.reason,
    },
  };
}

/** Writes the event for a refusal. Never throws. */
export async function auditAccessRefusal(
  context: Reactory.Server.IReactoryContext | null | undefined,
  refusal: IAccessRefusal,
): Promise<void> {
  const event = accessRefusalEvent(context, refusal);
  if (!event) return;
  let audit: any = null;
  try {
    audit = (context as any)?.getService?.('core.ReactoryAuditService@1.0.0');
  } catch {
    audit = null;
  }
  if (!audit || typeof audit.logAuditEvent !== 'function') return;
  try {
    await audit.logAuditEvent(event);
  } catch (error) {
    try {
      (context as any)?.log?.('A refused workflow access could not be audited', { error, resourceId: event.resourceId }, 'error');
    } catch {
      /* logging must not break the refusal */
    }
  }
}
