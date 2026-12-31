import mongoose from 'mongoose';
import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, property, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver';
import TaskModel, { ITaskDocument } from '../../models/Task';
import { IReactoryWorkflowService } from '../../services/Workflow/types';
import { TASK_COMPLETED_EVENT } from '../../workflow/YamlFlow/steps/core/UserActivityStep';
import {
  assertNotStepApprovalTask,
  assertNotStepApprovalTaskCategory,
  assertWorkflowTaskAccess,
  assertWorkflowTaskBindingAllowed,
  WorkflowTaskAccessGrant,
} from './taskAccess';

const getWorkflowService = (context: Reactory.Server.IReactoryContext): IReactoryWorkflowService => {
  return context.getService('core.ReactoryWorkflowService@1.0.0') as IReactoryWorkflowService;
};

/**
 * The fields `updateTask` may change: those of the UpdateTaskInput GraphQL type.
 * Anything else, such as the task's user, instance or step, stays as it was, so an
 * update cannot move a task onto someone else or onto a workflow.
 */
const UPDATABLE_TASK_FIELDS = [
  'title',
  'description',
  'percentComplete',
  'category',
  'workflowStatus',
  'status',
  'dueDate',
  'completionDate',
  'resultData',
  'label',
] as const;

/** Leaves an audit line when a workflow admin acts on a task that is not theirs. */
const logAdminActionOnTask = (
  context: Reactory.Server.IReactoryContext,
  grant: WorkflowTaskAccessGrant,
  task: any,
  action: 'updated' | 'completed' | 'deleted',
) => {
  if (grant !== 'client_admin') return;
  context.log(
    `Task ${task._id.toString()} ${action} by a workflow admin on behalf of its assignee`,
    { taskId: task._id.toString(), instanceId: task.instanceId, assignee: task.user ? String(task.user) : undefined },
    'info',
    'TaskResolver',
  );
};

/**
 * Whether a step of the instance is suspended waiting for this task to complete.
 * A `user_activity` step waits on the task-completed event keyed by the id of the
 * task it raised, so a match shows the task came from that step. A task someone
 * created by hand has no step waiting on its id.
 */
const isStepWaitingOnTask = (instance: any, taskId: string): boolean =>
  Array.isArray(instance?.executionPointers) &&
  instance.executionPointers.some(
    (pointer: any) =>
      pointer?.eventName === TASK_COMPLETED_EVENT &&
      pointer?.eventKey === taskId &&
      pointer?.eventPublished !== true,
  );

// @ts-ignore
@resolver
class TaskResolver {
  resolver: any;

  // QUERIES

  @roles(['USER'], 'args.context')
  @query('userTasks')
  async getUserTasks(
    obj: any,
    params: {
      status?: string;
      category?: string;
      page?: number;
      limit?: number;
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const filter: any = {
      user: new mongoose.Types.ObjectId(context.user._id),
    };

    if (params.status) {
      filter.status = params.status;
    }
    if (params.category) {
      filter.category = params.category;
    }

    const page = Math.max(1, params.page || 1);
    const limit = Math.min(100, Math.max(1, params.limit || 20));
    const skip = (page - 1) * limit;

    const [tasks, total] = await Promise.all([
      TaskModel.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .exec(),
      TaskModel.countDocuments(filter).exec(),
    ]);

    return {
      tasks,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  @roles(['USER'], 'args.context')
  @query('userWorkflowTasks')
  async getUserWorkflowTasks(
    obj: any,
    params: {
      workflowId?: string;
      instanceId?: string;
      status?: string;
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const filter: any = {
      user: new mongoose.Types.ObjectId(context.user._id),
    };

    if (params.workflowId) {
      filter.workflowId = params.workflowId;
    }
    if (params.instanceId) {
      filter.instanceId = params.instanceId;
    }
    if (params.status) {
      filter.status = params.status;
    } else {
      // Default to pending / in-progress tasks awaiting user input
      filter.status = { $in: ['pending', 'in_progress', 'awaiting_input'] };
    }

    return TaskModel.find(filter).sort({ createdAt: -1 }).exec();
  }

  @roles(['USER'], 'args.context')
  @query('task')
  async getTask(
    obj: any,
    params: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!params.id) return null;
    const task = await TaskModel.findById(params.id).exec();
    if (!task) return null;
    // Only the task's own user, or a workflow admin of the instance's client.
    await assertWorkflowTaskAccess(task, context, 'read');
    return task;
  }

  // MUTATIONS

  @roles(['USER'], 'args.context')
  @mutation('createTask')
  async createTask(
    obj: any,
    params: {
      input: {
        title: string;
        description?: string;
        category?: string;
        workflowStatus?: string;
        status?: string;
        workflowId?: string;
        instanceId?: string;
        stepId?: string;
        stepNumber?: number;
        componentFqn?: string;
        componentProps?: any;
        formSchemaId?: string;
        dueDate?: Date;
        startDate?: Date;
        label?: string[];
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    // A task with an instance or step id is tied to that workflow: a user_activity
    // step re-uses a pending task it finds for its instance and step, and the task's
    // completion is what resumes it. Only a workflow admin of the instance's client
    // may create one. Checked before anything is saved.
    // The task of a step approval request is made by the server only (WP-37).
    assertNotStepApprovalTaskCategory(params.input?.category);
    const binding = await assertWorkflowTaskBindingAllowed(params.input, context);
    if (binding === 'client_admin') {
      context.log(
        `Task bound to workflow instance ${params.input.instanceId} created by a workflow admin`,
        { instanceId: params.input.instanceId, stepId: params.input.stepId },
        'info',
        'TaskResolver',
      );
    }

    const task = new TaskModel({
      ...params.input,
      user: context.user._id,
      status: params.input.status || 'pending',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await task.save();

    // NOTE: see completeWorkflowTask — the AMQ publish that stood here targeted an
    // unregistered service behind a guard no context implements, so it never ran.

    return task;
  }

  @roles(['USER'], 'args.context')
  @mutation('updateTask')
  async updateTask(
    obj: any,
    params: {
      id: string;
      input: {
        title?: string;
        description?: string;
        percentComplete?: number;
        category?: string;
        workflowStatus?: string;
        status?: string;
        dueDate?: Date;
        completionDate?: Date;
        resultData?: any;
        label?: string[];
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const task = await TaskModel.findById(params.id).exec();
    if (!task) {
      throw new Error(`Task not found with ID: ${params.id}`);
    }

    // Only the task's own user, or a workflow admin of the instance's client.
    // Checked before anything is changed.
    const grant = await assertWorkflowTaskAccess(task, context, 'update');
    // A step approval request's task changes only with the request (WP-37).
    await assertNotStepApprovalTask(task, 'update');
    assertNotStepApprovalTaskCategory(params.input?.category);
    logAdminActionOnTask(context, grant, task, 'updated');

    const changes: Record<string, any> = {};
    for (const field of UPDATABLE_TASK_FIELDS) {
      if (params.input && Object.prototype.hasOwnProperty.call(params.input, field)) {
        changes[field] = (params.input as any)[field];
      }
    }
    Object.assign(task, changes, { updatedAt: new Date() });
    await task.save();

    return task;
  }

  @roles(['USER'], 'args.context')
  @mutation('completeWorkflowTask')
  async completeWorkflowTask(
    obj: any,
    params: {
      taskId: string;
      resultData?: any;
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const task = await TaskModel.findById(params.taskId).exec();
    if (!task) {
      return {
        success: false,
        message: `Task not found with ID: ${params.taskId}`,
        task: null,
      };
    }

    // Only the task's own user, or a workflow admin of the instance's client, may
    // complete it. Checked before anything is written or published.
    const grant = await assertWorkflowTaskAccess(task, context, 'complete');
    // A step approval request is answered with answerWorkflowStepApproval, which
    // shows the approver what the step will run; completing its task does not
    // answer it, and is refused (WP-37).
    await assertNotStepApprovalTask(task, 'complete');
    logAdminActionOnTask(context, grant, task, 'completed');

    // Mark task as completed. `completedBy` is taken from the AUTHENTICATED context,
    // never from the submitted payload: for an approval gate the approver's identity
    // is the audit trail, and a client-supplied one proves nothing.
    const completedBy = (context.user as any)?._id;
    const completedByEmail = (context.user as any)?.email;

    task.status = 'completed';
    task.percentComplete = 100;
    task.completionDate = new Date();
    task.resultData = params.resultData;
    task.completedBy = completedBy;
    task.completedByEmail = completedByEmail;
    task.updatedAt = new Date();
    await task.save();

    // The payload delivered to the resumed workflow step. The submitted resultData is
    // merged UNDER the server-stamped identity so a client cannot spoof the approver.
    const resumePayload = {
      ...(params.resultData && typeof params.resultData === 'object' ? params.resultData : {}),
      completedBy: completedBy ? String(completedBy) : undefined,
      completedByEmail,
      completedAt: task.completionDate.toISOString(),
      taskId: task._id.toString(),
    };

    let signalResult = null;
    // Resume the workflow that raised this task.
    //
    // The event is correlated by TASK ID, which is what the user_activity step
    // suspends on. Signalling by step id cannot be relied on: the engine stamps
    // pointer.stepName with the step's NAME when it has one, so a named step is
    // unmatchable by its YAML id, and one instance may hold several tasks at once.
    //
    // The tenant matters too — event subscriptions are matched strictly by tenant,
    // so publishing under the caller's partner would silently wake nothing whenever
    // the instance runs under a different one. publishWorkflowEvent resolves it from
    // the instance when we hand it the id.
    if (task.instanceId) {
      try {
        const workflowService = getWorkflowService(context);
        const instance = await workflowService.getWorkflowHistoryById(task.instanceId);
        const tenantId = (instance as any)?.tenantId || undefined;
        const taskId = task._id.toString();

        signalResult = await workflowService.publishWorkflowEvent(
          TASK_COMPLETED_EVENT,
          taskId,
          resumePayload,
          tenantId
        );

        // When the publish fails, try once more, but only if a step of the instance
        // is waiting on THIS task, which proves a user_activity step raised it.
        //
        // This used to call signalWorkflowInstance(instanceId, payload, stepId),
        // which publishes to every step waiting on the instance (or every step with
        // that name), each under its own event key. A task created by hand with
        // someone else's instance id could therefore resume their approval gate, or
        // a wait_event step whose secret correlation key it never knew. No step ever
        // waited on a user task under any other key: suspension and the task-id
        // correlation were introduced together, so nothing legitimate is lost.
        if (signalResult && (signalResult as any).success === false) {
          if (isStepWaitingOnTask(instance, taskId)) {
            signalResult = await workflowService.publishWorkflowEvent(
              TASK_COMPLETED_EVENT,
              taskId,
              resumePayload,
              tenantId
            );
          } else {
            context.log(
              `Task ${taskId} did not resume workflow instance ${task.instanceId}: no step is waiting on it`,
              { taskId, instanceId: task.instanceId, publishMessage: (signalResult as any).message },
              'warn',
              'TaskResolver'
            );
          }
        }
      } catch (err: any) {
        context.log(`Error signalling workflow instance ${task.instanceId}`, { error: err }, 'error', 'TaskResolver');
      }
    }

    // NOTE: the removed AMQ publish here referenced core.ReactoryAMQService@1.0.0,
    // which is not a registered service, behind a `hasFeature` guard no context
    // implements — it never ran. The workflow itself is resumed by the event
    // published above, which is the part that matters; UI notification is handled by
    // polling until a server→browser transport exists.

    // Check if this task is associated with a Reactor Chat tool approval
    if (task.componentProps?.chatSessionId) {
      try {
        const conversationService = context.getService<any>('reactor.ReactorConversationService@1.0.0');
        if (conversationService) {
          const isApproved = params.resultData?.approved === true || params.resultData?.decision === 'approved';
          // The resume/interrupt is fire-and-forget ON PURPOSE: the approver's task
          // acknowledgement must not block on a long agent turn. What is not
          // acceptable is an UNHANDLED promise — a rejection here used to escape
          // the surrounding try/catch (which only sees synchronous throws) and
          // reach the process-level `unhandledRejection` handler, which exits the
          // API. Both branches therefore attach a rejection handler, and the
          // success log only fires once the call has actually resolved.
          if (isApproved) {
            const newMax = params.resultData?.newMaxIterations || task.componentProps?.newMaxIterations || (task.componentProps?.maxIterations ? task.componentProps.maxIterations + 10 : undefined);
            void conversationService
              .continueToolExecution(
                task.componentProps.chatSessionId,
                task.componentProps.personaId,
                newMax
              )
              .then(() => {
                // Only now is the resume known to have happened.
                context.log(`Resumed chat session ${task.componentProps.chatSessionId} after task approval`, { newMax }, 'info', 'TaskResolver');
              })
              .catch((err: any) => {
                context.log(
                  `Could not resume chat session ${task.componentProps.chatSessionId} after approval: ${err?.message ?? String(err)}`,
                  { error: err },
                  'error',
                  'TaskResolver'
                );
              });
          } else {
            void conversationService
              .interruptToolExecution(
                task.componentProps.chatSessionId,
                task.componentProps.personaId,
                params.resultData?.reason || 'Declined in task queue'
              )
              .then(() => {
                context.log(`Interrupted chat session ${task.componentProps.chatSessionId} after task decline`, {}, 'info', 'TaskResolver');
              })
              .catch((err: any) => {
                context.log(
                  `Could not interrupt chat session ${task.componentProps.chatSessionId} after decline: ${err?.message ?? String(err)}`,
                  { error: err },
                  'error',
                  'TaskResolver'
                );
              });
          }
        }
      } catch (chatResumeErr: any) {
        context.log(`Error resuming chat session from task ${task._id}: ${chatResumeErr.message}`, { error: chatResumeErr }, 'warn', 'TaskResolver');
      }
    }

    return {
      success: true,
      message: 'Workflow task completed and workflow signaled successfully',
      task,
      signalResult,
    };
  }

  @roles(['USER'], 'args.context')
  @mutation('deleteTask')
  async deleteTask(
    obj: any,
    params: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const task = await TaskModel.findById(params.id).exec();
    if (!task) {
      return { success: false, message: `Task not found with ID: ${params.id}` };
    }

    // Only the task's own user, or a workflow admin of the instance's client.
    // Checked before anything is removed.
    const grant = await assertWorkflowTaskAccess(task, context, 'delete');
    await assertNotStepApprovalTask(task, 'delete');
    logAdminActionOnTask(context, grant, task, 'deleted');

    await TaskModel.findByIdAndDelete(params.id).exec();
    return { success: true, message: 'Task deleted successfully' };
  }

  // PROPERTY RESOLVERS

  @property('Task', 'id')
  taskId(obj: any) {
    return obj._id ? obj._id.toString() : obj.id;
  }

  @property('Task', 'user')
  async taskUser(obj: any, args: any, context: Reactory.Server.IReactoryContext) {
    if (!obj.user) return null;
    if (typeof obj.user === 'object' && obj.user.email) return obj.user;

    const userService = context.getService<Reactory.Service.IReactoryUserService>('core.UserService@1.0.0');
    if (userService) {
      return userService.findUserById(obj.user);
    }
    return null;
  }
}

export default TaskResolver;
