/**
 * The tenant a task-completion event must be published under, when the caller
 * is the task's own user.
 *
 * A `user_activity` step raises a task for a user and waits for the
 * `workflow.task.completed` event keyed by the task id, in its run's tenant.
 * That user is often not the one who started the run, so they may not read the
 * run to learn its tenant, and the run's client need not be the one they act
 * in (a scheduled run belongs to the schedule's client). When the event names a
 * task whose user is the caller, the tenant is taken from the task's run here,
 * and the publish is allowed into it: being the task's user is the grant.
 *
 * Any other event, a task of someone else, or a task without a run gives null,
 * and the ordinary rule (the caller's own client) applies.
 */
import type Reactory from '@reactorynet/reactory-core';
import { TASK_COMPLETED_EVENT } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/core/UserActivityStep';

/** The fields of a task this needs. */
export interface ITaskEventSubject {
  user?: unknown;
  instanceId?: unknown;
}

export type TaskLoader = (taskId: string) => Promise<ITaskEventSubject | null>;

const idOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const raw = (value as any)?._id ?? value;
  const text = String(raw).trim();
  return text.length > 0 ? text : null;
};

const loadTaskById: TaskLoader = async (taskId) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  const TaskModel = require('@reactory/server-modules/reactory-core/models/Task').default;
  return TaskModel.findById(taskId).select({ user: 1, instanceId: 1 }).lean().exec();
};

let taskLoader: TaskLoader = loadTaskById;

/** Replaces the task lookup (tests). */
export function setTaskEventLoader(loader: TaskLoader | null): void {
  taskLoader = loader ?? loadTaskById;
}

/**
 * The run tenant for a task-completion event published by the task's own user,
 * or null. `lifecycleManager.getWorkflowHistoryById` is the internal, unchecked
 * read: the task grant has been established before it is used.
 */
export async function taskEventTenant(
  context: Reactory.Server.IReactoryContext,
  eventName: string,
  eventKey: string,
  lifecycleManager: any,
): Promise<string | null> {
  if (eventName !== TASK_COMPLETED_EVENT || !eventKey) return null;
  const callerId = idOf((context?.user as any)?._id ?? (context?.user as any)?.id);
  if (!callerId) return null;

  let task: ITaskEventSubject | null = null;
  try {
    task = await taskLoader(eventKey);
  } catch {
    return null;
  }
  if (!task || idOf(task.user) !== callerId) return null;
  const instanceId = idOf(task.instanceId);
  if (!instanceId || typeof lifecycleManager?.getWorkflowHistoryById !== 'function') return null;

  try {
    const run = await lifecycleManager.getWorkflowHistoryById(instanceId);
    return run?.tenantId ? String(run.tenantId) : null;
  } catch {
    return null;
  }
}
