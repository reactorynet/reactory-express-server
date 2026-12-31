/**
 * Who may read, update, complete or delete a task, and who may create a task tied
 * to a workflow instance.
 *
 * Without these checks, any authenticated USER could read, change, complete or
 * delete any task by id, including an approval gate raised by a `user_activity`
 * step in someone else's workflow. A caller may act on an existing task when either:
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
 * Creating a task with an `instanceId` or `stepId` ties it to a workflow: a
 * `user_activity` step re-uses a pending task it finds for its instance and step,
 * and completing a task publishes the event that resumes the step waiting on it.
 * Only an ADMIN or WORKFLOW_ADMIN of the instance's client may create one. Anyone
 * with the USER role may still create a task with neither field, for themselves.
 * Workflow steps write their tasks to the model directly and are not affected.
 *
 * Refusals throw the same `InsufficientPermissions` error the `@roles` decorator
 * throws, so callers see one error shape for both checks.
 */
import Reactory from '@reactorynet/reactory-core';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { IReactoryWorkflowService } from '../../services/Workflow/types';
import { getStepApprovals } from '../../workflow/approvals/runtime';
import { STEP_APPROVAL_TASK_CATEGORY } from '../../workflow/approvals/StepApprovalService';

/** Roles that let a caller act on any task of a workflow instance in their client. */
export const WORKFLOW_TASK_ADMIN_ROLES: readonly string[] = ['ADMIN', 'WORKFLOW_ADMIN'];

export type WorkflowTaskOperation = 'read' | 'update' | 'complete' | 'delete';

/** Why access was granted: the task is the caller's own, or the caller administers its client. */
export type WorkflowTaskAccessGrant = 'assignee' | 'client_admin';

/** The fields of a task this check reads. */
export interface IWorkflowTaskAccessSubject {
  _id?: any;
  user?: any;
  instanceId?: string | null;
}

/** The fields of a new task that tie it to a workflow. */
export interface IWorkflowTaskBinding {
  instanceId?: string | null;
  stepId?: string | null;
}

/**
 * Why a new task may be created: it is not tied to a workflow, or the caller
 * administers the client of the instance it is tied to.
 */
export type WorkflowTaskBindingGrant = 'unbound' | 'client_admin';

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
 * Whether the caller holds ADMIN or WORKFLOW_ADMIN in their current client, and
 * that client is the one the workflow instance runs under. The instance is loaded
 * only once the caller is known to hold one of those roles. `subject` names what
 * the check is for, in the warning logged when the instance cannot be loaded.
 */
async function isAdminOfInstanceClient(
  instanceId: string | null | undefined,
  context: Reactory.Server.IReactoryContext,
  subject: string,
): Promise<boolean> {
  // Checked before hasRole: the context's hasRole reads the current partner, and
  // with no partner there is no client to be an admin of.
  const callerClientKey = (context?.partner as any)?.key ? String((context.partner as any).key) : undefined;
  if (!callerClientKey) return false;

  const isClientAdmin = WORKFLOW_TASK_ADMIN_ROLES.some((role) => context.hasRole(role) === true);
  if (!isClientAdmin) return false;

  if (!instanceId) return false;

  let instance: any = null;
  try {
    const workflowService = context.getService('core.ReactoryWorkflowService@1.0.0') as IReactoryWorkflowService;
    instance = workflowService ? await workflowService.getWorkflowHistoryById(instanceId) : null;
  } catch (err: any) {
    context.log(
      `Could not load workflow instance ${instanceId} to check access to ${subject}`,
      { error: err?.message ?? String(err) },
      'warn',
      'TaskResolver',
    );
    return false;
  }

  const instanceClient = instanceClientKey(instance);
  return instanceClient !== undefined && instanceClient === callerClientKey;
}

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

  const subject = `task ${idOf(task?._id) ?? ''}`.trim();
  return (await isAdminOfInstanceClient(task?.instanceId, context, subject)) ? 'client_admin' : null;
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

/**
 * Throws `InsufficientPermissions` unless the caller may create a task with this
 * binding. A task with neither `instanceId` nor `stepId` needs nothing beyond the
 * USER role. Otherwise the caller must hold ADMIN or WORKFLOW_ADMIN in the client
 * the instance runs under. Being the task's user counts for nothing here, since
 * every task a caller creates is their own. A `stepId` without an `instanceId` is
 * refused: there is no instance whose client could allow it.
 */
export async function assertWorkflowTaskBindingAllowed(
  binding: IWorkflowTaskBinding | null | undefined,
  context: Reactory.Server.IReactoryContext,
): Promise<WorkflowTaskBindingGrant> {
  const instanceId = binding?.instanceId ? String(binding.instanceId) : undefined;
  const stepId = binding?.stepId ? String(binding.stepId) : undefined;
  if (!instanceId && !stepId) return 'unbound';

  if (instanceId && (await isAdminOfInstanceClient(instanceId, context, 'a new task bound to it'))) {
    return 'client_admin';
  }

  const callerId = idOf((context?.user as any)?._id) ?? 'anonymous';
  throw new InsufficientPermissions(
    instanceId
      ? `User [${callerId}] does not have permissions to create a task bound to workflow instance ${instanceId}`
      : `User [${callerId}] cannot create a task bound to workflow step ${stepId} without a workflow instance`,
    { operation: 'create', instanceId, stepId, allowedRoles: [...WORKFLOW_TASK_ADMIN_ROLES] },
  );
}

/** The message for a refused change to a step approval request's task. */
export const STEP_APPROVAL_TASK_MESSAGE =
  'This task belongs to a workflow step approval request. Answer the request with answerWorkflowStepApproval; the task follows it.';

/**
 * Throws `InsufficientPermissions` when the task is the task of a step
 * approval request (WP-37). The server writes that task when it makes the
 * request and closes it with the request; `updateTask`, `deleteTask` and
 * `completeWorkflowTask` neither change it nor answer the request. A task is
 * such a task when an approval record names it, or, should the records not be
 * readable, when it carries the category only the server gives one.
 */
export async function assertNotStepApprovalTask(
  task: { _id?: any; category?: string | null },
  operation: WorkflowTaskOperation,
): Promise<void> {
  let isApprovalTask = task?.category === STEP_APPROVAL_TASK_CATEGORY;
  const approvals = getStepApprovals();
  const taskId = idOf(task?._id);
  if (!isApprovalTask && approvals && taskId) {
    isApprovalTask = !!(await approvals.store.findByTaskId(taskId));
  }
  if (isApprovalTask) {
    throw new InsufficientPermissions(STEP_APPROVAL_TASK_MESSAGE, { taskId, operation, code: 'STEP_APPROVAL_TASK' });
  }
}

/** Throws `InsufficientPermissions` for a task category only the server gives (a step approval request's). */
export function assertNotStepApprovalTaskCategory(category: unknown): void {
  if (typeof category === 'string' && category.trim().toLowerCase() === STEP_APPROVAL_TASK_CATEGORY) {
    throw new InsufficientPermissions(
      `The task category "${STEP_APPROVAL_TASK_CATEGORY}" is kept for workflow step approval requests, which only the server makes.`,
      { code: 'STEP_APPROVAL_TASK' },
    );
  }
}
