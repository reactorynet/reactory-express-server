/**
 * Deleting run history (plan sections 3.8 and 3.2): deleting a run's history
 * needs the same right as cancelling the run, within the run's client. That is
 * the run's starter, workflow administrators and operators of the run's
 * client, and platform roles (`runAccess.ts`, `RUN_CONTROL`); the resolvers'
 * role gate (ADMIN, WORKFLOW_ADMIN) still comes first.
 *
 * History is deleted only for a run that was loaded and that the caller may
 * control; a run that cannot be loaded (unknown, or its read failed) is never
 * deleted.
 *
 * - `deleteWorkflowHistory(id)`: a run the caller may not control, or that
 *   cannot be loaded, is answered exactly as an unknown one, and nothing is
 *   deleted.
 * - `deleteWorkflowHistoryBatch(ids)`: every id is checked; an id the caller
 *   may not control, or that cannot be loaded, is left out and counts like an
 *   id that does not exist. The count is of what was deleted.
 * - `clearWorkflowHistory(definitionId)`: only runs in the caller's list scope
 *   are deleted (`runListScope`: the caller's client, and only their own runs
 *   unless they see every run of the client), enforced in the query. A caller
 *   with no client deletes nothing. A run with no client (recorded before runs
 *   carried one) is never in a scope, so clearing never deletes it; by id it
 *   follows the run rule as written in `runAccess.ts`.
 *
 * Each call that deletes something writes `workflow_run.delete` with the
 * caller, their client, the runs or workflow, and the count. Ids of runs the
 * caller may not control are never written.
 */
import type Reactory from '@reactorynet/reactory-core';
import { loadRun, RUN_CONTROL, type WorkflowRunAccess } from './runAccess';
import type { IWorkflowOperationResult } from './types';

export const RUN_DELETE_AUDIT_ACTION = 'workflow_run.delete';
export const RUN_DELETE_AUDIT_RESOURCE = 'workflow_run';

type DeleteOperation = 'delete' | 'delete_batch' | 'clear';

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** Writes the audit event for a deletion that deleted something. Never throws. */
export async function auditRunDeletion(
  context: Reactory.Server.IReactoryContext,
  operation: DeleteOperation,
  details: { instanceIds?: string[]; workflowDefinitionId?: string | null; deletedCount: number },
): Promise<void> {
  if (!details.deletedCount) return;
  let audit: any = null;
  try {
    audit = (context as any)?.getService?.('core.ReactoryAuditService@1.0.0');
  } catch {
    audit = null;
  }
  if (!audit || typeof audit.logAuditEvent !== 'function') return;
  const actorId = text((context as any)?.user?._id);
  const clientId = text((context as any)?.partner?._id);
  const resourceId = operation === 'clear'
    ? text(details.workflowDefinitionId)
    : (details.instanceIds && details.instanceIds.length === 1 ? details.instanceIds[0] : null);
  try {
    await audit.logAuditEvent({
      action: RUN_DELETE_AUDIT_ACTION,
      source: 'core.ReactoryWorkflowService',
      actorType: 'user',
      ...(actorId ? { actorId, user: actorId } : {}),
      eventType: 'delete',
      resourceType: RUN_DELETE_AUDIT_RESOURCE,
      ...(resourceId ? { resourceId } : {}),
      ...(clientId ? { organizationId: clientId } : {}),
      success: true,
      metadata: {
        operation,
        deletedCount: details.deletedCount,
        ...(details.instanceIds ? { instanceIds: details.instanceIds } : {}),
        ...(details.workflowDefinitionId ? { workflowDefinitionId: details.workflowDefinitionId } : {}),
      },
    });
  } catch (error) {
    try {
      (context as any)?.log?.('A run history deletion could not be audited', { error }, 'error');
    } catch {
      /* the deletion stands */
    }
  }
}

/**
 * Whether the caller may delete this run's history: only a run that was
 * loaded and that the caller may control. A run that cannot be loaded (it does
 * not exist, or reading it failed) is never passed on to be deleted.
 */
async function mayDelete(runAccess: WorkflowRunAccess, lifecycleManager: any, instanceId: string): Promise<boolean> {
  let run: any = null;
  try {
    run = await loadRun(lifecycleManager, instanceId);
  } catch {
    run = null;
  }
  if (!run) return false;
  return runAccess.can(RUN_CONTROL, run);
}

export async function deleteRunHistory(
  context: Reactory.Server.IReactoryContext,
  runAccess: WorkflowRunAccess,
  lifecycleManager: any,
  instanceId: string,
): Promise<IWorkflowOperationResult> {
  if (!(await mayDelete(runAccess, lifecycleManager, instanceId))) {
    // Exactly what the lifecycle manager answers for an id it does not know.
    return { success: false, message: `Workflow instance ${instanceId} not found`, data: { deletedCount: 0 } };
  }
  const result = await lifecycleManager.deleteWorkflowHistory(instanceId);
  await auditRunDeletion(context, 'delete', { instanceIds: [instanceId], deletedCount: result?.deletedCount ?? 0 });
  return { success: result.success, message: result.message, data: { deletedCount: result.deletedCount } };
}

export async function deleteRunHistoryBatch(
  context: Reactory.Server.IReactoryContext,
  runAccess: WorkflowRunAccess,
  lifecycleManager: any,
  instanceIds: string[],
): Promise<IWorkflowOperationResult> {
  const requested = Array.isArray(instanceIds) ? instanceIds : [];
  const permitted: string[] = [];
  for (const instanceId of requested) {
    if (await mayDelete(runAccess, lifecycleManager, instanceId)) permitted.push(instanceId);
  }
  if (requested.length > 0 && permitted.length === 0) {
    // Exactly what the lifecycle manager answers when none of the ids exists.
    return { success: true, message: 'Successfully deleted 0 workflow instances', data: { deletedCount: 0 } };
  }
  const result = await lifecycleManager.deleteWorkflowHistoryBatch(permitted);
  await auditRunDeletion(context, 'delete_batch', { instanceIds: permitted, deletedCount: result?.deletedCount ?? 0 });
  return { success: result.success, message: result.message, data: { deletedCount: result.deletedCount } };
}

export async function clearRunHistory(
  context: Reactory.Server.IReactoryContext,
  runAccess: WorkflowRunAccess,
  lifecycleManager: any,
  workflowDefinitionId: string,
): Promise<IWorkflowOperationResult> {
  const scope = await runAccess.listScope();
  if (!scope) {
    return { success: true, message: `Successfully cleared 0 workflow instances for ${workflowDefinitionId}`, data: { deletedCount: 0, skippedSalvage: 0, blockedInstanceIds: [], hasMore: false } };
  }
  const result = await lifecycleManager.clearWorkflowHistory(workflowDefinitionId, { scope });
  await auditRunDeletion(context, 'clear', { workflowDefinitionId, deletedCount: result?.deletedCount ?? 0 });
  return {
    success: result.success,
    message: result.message,
    data: {
      deletedCount: result.deletedCount,
      skippedSalvage: result.skippedSalvage ?? 0,
      blockedInstanceIds: result.blockedInstanceIds ?? [],
      hasMore: result.hasMore ?? false,
    },
  };
}
