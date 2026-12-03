/**
 * Who may read or complete a task.
 *
 * Without this check, any authenticated USER could read or complete any task by id,
 * including an approval gate raised by a `user_activity` step in someone else's
 * workflow. A caller is now allowed when either:
 *
 *  - they are the task's user. A `user_activity` step stores its resolved assignee
 *    in `task.user` (an email is looked up; if no user matches, the step falls back
 *    to the user who started the workflow). For tasks raised in any other way,
 *    `task.user` is the user the task belongs to. One field covers both.
 *  - they hold ADMIN or WORKFLOW_ADMIN in their current client, and that client is
 *    the one the task's workflow instance runs under.
 *
 * The instance's client is its engine tenant (the client key it was started under).
 * When the tenant is empty, the client of the identity stamped on the instance is
 * used instead. A task with no instance, or whose instance cannot be loaded, has no
 * client, so only its own user can act on it. That includes chat tool approvals,
 * whose `instanceId` holds a conversation id rather than a workflow instance id.
 *
 * Refusals throw the same `InsufficientPermissions` error the `@roles` decorator
 * throws, so callers see one error shape for both checks.
 */
import Reactory from '@reactorynet/reactory-core';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { IReactoryWorkflowService } from '../../services/Workflow/types';

/** Roles that let a caller act on any task of a workflow instance in their client. */
export const WORKFLOW_TASK_ADMIN_ROLES: readonly string[] = ['ADMIN', 'WORKFLOW_ADMIN'];

export type WorkflowTaskOperation = 'read' | 'complete';

/** Why access was granted: the task is the caller's own, or the caller administers its client. */
export type WorkflowTaskAccessGrant = 'assignee' | 'client_admin';

/** The fields of a task this check reads. */
export interface IWorkflowTaskAccessSubject {
  _id?: any;
  user?: any;
  instanceId?: string | null;
}

/**
 * The string form of an id that may arrive as an ObjectId, a plain string, or a
 * populated document. An ObjectId's `_id` returns the ObjectId itself under
 * mongoose, so it is converted directly instead of being followed.
 */
const idOf = (value: any): string | undefined => {
  if (value === null || value === undefined) return undefined;
  if (
    typeof value === 'object' &&
    typeof value.toHexString !== 'function' &&
    value._id !== undefined &&
    value._id !== value
  ) {
    return idOf(value._id);
  }
  const id = String(value);
  return id.length > 0 ? id : undefined;
};

/** The client key a workflow instance runs under, or undefined when it has none. */
const instanceClientKey = (instance: any): string | undefined => {
  const key = instance?.tenantId || instance?.data?.__identity?.partnerKey;
  return key ? String(key) : undefined;
};

/**
 * Works out whether the caller may act on the task. Returns why access is granted,
 * or null when it is not. The workflow instance is loaded only when the caller is
 * not the task's own user but holds an admin role in their current client.
 */
export async function resolveWorkflowTaskAccess(
  task: IWorkflowTaskAccessSubject,
  context: Reactory.Server.IReactoryContext,
): Promise<WorkflowTaskAccessGrant | null> {
  const callerId = idOf((context?.user as any)?._id);
  if (!callerId) return null;

  if (idOf(task?.user) === callerId) return 'assignee';

  // Checked before hasRole: the context's hasRole reads the current partner, and
  // with no partner there is no client to be an admin of.
  const callerClientKey = (context.partner as any)?.key ? String((context.partner as any).key) : undefined;
  if (!callerClientKey) return null;

  const isClientAdmin = WORKFLOW_TASK_ADMIN_ROLES.some((role) => context.hasRole(role) === true);
  if (!isClientAdmin) return null;

  if (!task?.instanceId) return null;

  let instance: any = null;
  try {
    const workflowService = context.getService('core.ReactoryWorkflowService@1.0.0') as IReactoryWorkflowService;
    instance = workflowService ? await workflowService.getWorkflowHistoryById(task.instanceId) : null;
  } catch (err: any) {
    context.log(
      `Could not load workflow instance ${task.instanceId} to check access to task ${idOf(task._id)}`,
      { error: err?.message ?? String(err) },
      'warn',
      'TaskResolver',
    );
    return null;
  }

  const taskClientKey = instanceClientKey(instance);
  return taskClientKey !== undefined && taskClientKey === callerClientKey ? 'client_admin' : null;
}

/**
 * Throws `InsufficientPermissions` unless the caller may act on the task.
 * Returns why access was granted.
 */
export async function assertWorkflowTaskAccess(
  task: IWorkflowTaskAccessSubject,
  context: Reactory.Server.IReactoryContext,
  operation: WorkflowTaskOperation,
): Promise<WorkflowTaskAccessGrant> {
  const grant = await resolveWorkflowTaskAccess(task, context);
  if (grant) return grant;

  const callerId = idOf((context?.user as any)?._id) ?? 'anonymous';
  const taskId = idOf(task?._id);
  throw new InsufficientPermissions(
    `User [${callerId}] does not have permissions to ${operation} task ${taskId ?? ''}`.trim(),
    { taskId, operation, allowedRoles: [...WORKFLOW_TASK_ADMIN_ROLES] },
  );
}
